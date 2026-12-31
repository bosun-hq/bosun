import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BarChart3, Columns2, ListTodo, MessageSquare, PanelRightOpen, Plus, Settings, X } from "lucide-react";
import {
  projectHomesOf,
  buildWorkTasks,
  workTaskInput,
  clearAllPendingOtp,
  leaveRefusedAccount,
  loadLeftCopies,
  loadLeftNotice,
  type LeftCopies,
  clearPersistedWebSession,
  DesktopBridgeDataSource,
  getDesktopBridgeConfig,
  hasPersistedSessionHint,
  IndexedDbLocalStore,
  loadPendingOtp,
  loadDeviceKeys,
  recordTrackedSelfDevice,
  saveAccountDevice,
  resolveAuthorizedSubtaskChild,
  restoreValidatedWebSession,
  validateDesktopBridgeConfig,
  validateRelayUrl,
  WebAccountClient,
  WebDeviceKeys,
  WebRecoverySyncStore,
  successorOf,
  lostAttachment,
  type ArtifactItem,
  type BosunDataSource,
  type DeviceKeyStore,
  type DraftQuote,
  type DraftTarget,
  type StoredDraft,
  type MachineId,
  type PendingAttachment,
  type RecoverySyncKeyStore,
  type RuntimeLabel,
  type SubtaskItem,
  type ThreadId,
  type ThreadSummary,
  type UsageRange,
  type UsageViewTab,
  type WebLocalStore,
  type WebPushEnvironment,
  type ProjectHome,
  github,
} from "@bosun/client-core";
import {
  CommandPalette,
  DesktopSidebar,
  DesktopStatusBar,
  DesktopTopBar,
  type DesktopRoute,
} from "./components/DesktopChrome.tsx";
import { detailsFitBeside, DetailsPanel } from "./components/DetailsPanel.tsx";
import { otherTaskView, type MapPlace } from "./components/OrchestrationMapView.tsx";
import { ArtifactPreviewPane } from "./components/ArtifactPreviewPane.tsx";
import { ConnectMachineDialog } from "./components/ConnectMachineDialog.tsx";
import {
  DesktopSettingsPage,
  type DesktopSettingsSection,
} from "./components/DesktopSettingsPage.tsx";
import {
  AccountHandoverDialog,
  accountHandoverSummary,
  useAccountHandover,
} from "./components/AccountHandover.tsx";
import { NewDeviceNotice } from "./components/AccountDevices.tsx";
import { AgentSetupPage } from "./components/AgentSetupPage.tsx";
import { LocalMachineFaultNotice, LocalMachineModal } from "./components/LocalMachineModal.tsx";
import { waitingOf, waitingWord } from "./components/sidebar-model.ts";
import { NotificationBanners, type LocalNotificationBanner } from "./components/NotificationBanners.tsx";
import { MobileDockNav } from "./components/Primitives.tsx";
import { SessionCheckSkeleton } from "./components/SessionSkeleton.tsx";
import { useReplacementSync } from "./state/machine-replacements.ts";
import type { UnsentDraft } from "./components/MobileComposer.tsx";
import { NewThreadScreen, threadTitle, type UnsentStart } from "./screens/NewThreadScreen.tsx";
import { SettingsTab, type SettingsSubpage } from "./screens/SettingsTab.tsx";
import {
  isLoopbackBrowserOrigin,
  SignInScreen,
  type WebAuthServices,
} from "./screens/SignInScreen.tsx";
import { TasksTab, type ProjectTool } from "./screens/TasksTab.tsx";
import { useStoredState } from "./components/useStoredState.ts";
import { isOpenProject, ProjectScreen, ProjectTabs, type ProjectView } from "./screens/ProjectScreen.tsx";
import { IncomingTaskDialog } from "./components/IncomingTaskCard.tsx";
import { ThreadActionsProvider } from "./components/ThreadActions.tsx";
import { canMoveThread, isThreadMovedOrMoving, MoveThreadDialog } from "./components/MoveThread.tsx";
import { linkChoices, ThreadLinksDialog } from "./components/ThreadLinks.tsx";
import { NewProjectDialog } from "./components/NewProjectDialog.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { DEFAULT_THREAD_LIST_VIEW, ThreadsTab, type ThreadListView } from "./screens/ThreadsTab.tsx";
import {
  usageAvailableWidth,
  UsageBarActions,
  UsageBarLeft,
  UsageTab,
  useUsageRefresh,
  usageToolbarLayout,
  type UsageController,
} from "./screens/UsageTab.tsx";
import { clearPictures } from "./state/pictures.ts";
import { clearKept } from "./state/kept.ts";
import { jumpIn } from "./state/jump.ts";
import { clearFilePreviews } from "./files/useFilePreview.ts";
import { clearRecentFiles } from "./state/recent-files.ts";
import { openAnnotations } from "./state/annotations.ts";
import { openArtifactStorage } from "./state/artifact-storage.ts";
import { clearDiffNotes, moveDiffNotes, openDiffNotes, threadsWithDiffNotes } from "./state/diff-notes.ts";
import { OpeningThreads } from "./components/Loading.tsx";
import { useDefaultThread, useMissingThread } from "./state/default-thread.ts";
import { isShortcut, type ShortcutId } from "./state/shortcuts.ts";
import { useWindowStatus } from "./state/useWindowStatus.ts";
import { PhoneTabPage, type PhoneTab } from "./components/PhonePage.tsx";
import { TerminalDock } from "./components/TerminalPanel.tsx";
import { Terminals, withoutProject } from "./state/terminals.ts";
import { PanelOpenersProvider, RightPanel, type PanelOpeners } from "./components/RightPanel.tsx";
import {
  activeTab,
  CLOSED_PANEL,
  closeTab,
  hidePanel,
  openTab,
  PANEL_DRAWER_BREAKPOINT,
  restoreMain,
  togglePanel,
  type PanelLayout,
  type PanelTab,
} from "./state/right-panel.ts";
import { PreferencesProvider, usePreferences } from "./state/preferences.tsx";
import { useDraftSyncOff } from "./state/draft-sync.ts";
import { browserDraftStore, clearDrafts, keepDrafts, openDrafts, type Draft } from "./state/drafts.ts";
import { isEmptyDraft, joinDrafts, paneDraftKey, sameTarget, useWorkspaceLayout, type PaneDraftState } from "./state/workspace-layout.tsx";
import { mobileLinkRoute } from "@bosun/client-core/mobile";
import { attachMobilePush, mobilePushFor, mobileShell } from "./mobile/shell.ts";

type MainTab = "threads" | "tasks" | "usage" | "settings";

/** The request behind an item of 等你处理 that is a task from another machine. It has no session to open. */
function incomingTaskAt(source: BosunDataSource, threadId: ThreadId, itemId?: string): string | undefined {
  return source.incomingTasks?.().find(t => t.threadId === threadId && (!itemId || t.requestId === itemId))?.id;
}

function useWindowWidth(): number {
  const [width, setWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 390,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

interface ParsedDeepLink {
  tab: MainTab;
  threadId: ThreadId | null;
  itemId: string | null;
  settingsSection?: DesktopSettingsSection;
}

function parseInitialDeepLink(pathname: string, search: string, hash: string): ParsedDeepLink {
  const effectivePath =
    pathname && pathname !== "/"
      ? pathname
      : hash.startsWith("#/")
        ? hash.slice(1)
        : "/";
  const [cleanPath = "/", hashSearch = ""] = effectivePath.split("?");
  const params = new URLSearchParams(search || hashSearch);
  const threadMatch = /^\/thread\/([^/]+)$/.exec(cleanPath);
  if (threadMatch?.[1]) {
    return {
      tab: "threads",
      threadId: decodeURIComponent(threadMatch[1]),
      itemId: params.get("item"),
    };
  }
  const threadParam = params.get("thread");
  if (threadParam) {
    return {
      tab: "threads",
      threadId: threadParam,
      itemId: params.get("item"),
    };
  }
  if (cleanPath === "/tasks" || cleanPath.startsWith("/tasks/")) {
    return { tab: "tasks", threadId: null, itemId: null };
  }
  if (cleanPath === "/usage" || cleanPath.startsWith("/usage/")) {
    return { tab: "usage", threadId: null, itemId: null };
  }
  if (cleanPath === "/settings" || cleanPath.startsWith("/settings/")) {
    return { tab: "settings", threadId: null, itemId: null, settingsSection: "chat" };
  }
  return { tab: "threads", threadId: null, itemId: null };
}

type AuthGateState =
  | { status: "checking" }
  | { status: "unauthenticated"; notice: string | null; canRetryRestore: boolean }
  | {
      status: "authenticated";
      source: BosunDataSource;
      nativeLocal: boolean;
      dataStore?: WebLocalStore;
    };

export interface BosunAppProps {
  /** Isolated test injection ONLY. Production browser/PWA launches never pass this prop. */
  initialSource?: BosunDataSource;
  /** Isolated test flag paired with `initialSource`. */
  initialSignedIn?: boolean;
  /** Isolated test flag indicating `initialSource` represents packaged Mac native local mode. */
  initialNativeLocal?: boolean;
  /** Isolated test hooks for Web auth storage, relay transport, and bridge validation. */
  authServices?: WebAuthServices;
  pushEnvOverride?: WebPushEnvironment;
}

function BosunShell({
  initialSource,
  initialSignedIn,
  initialNativeLocal = false,
  authServices,
  pushEnvOverride,
}: BosunAppProps) {
  const windowWidth = useWindowWidth();
  const isDesktop = windowWidth >= 900;

  // Hide floating phone dock automatically when soft keyboard shrinks viewport while typing
  useEffect(() => {
    if (isDesktop || typeof window === "undefined") {
      setMobileKeyboardOpen(false);
      return;
    }
    // The keyboard either covers the page, which shrinks only the visual viewport, or shrinks the page itself.
    const full = { width: window.innerWidth, height: window.innerHeight };
    const check = () => {
      const vv = window.visualViewport;
      if (window.innerWidth !== full.width) Object.assign(full, { width: window.innerWidth, height: window.innerHeight });
      full.height = Math.max(full.height, window.innerHeight);
      const active = document.activeElement;
      const editing =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable);
      const shrunk = Math.min(vv?.height ?? window.innerHeight, window.innerHeight) < full.height - 120;
      setMobileKeyboardOpen(Boolean(editing && shrunk));
    };
    const vv = window.visualViewport;
    vv?.addEventListener("resize", check);
    window.addEventListener("resize", check);
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", check);
    check();
    return () => {
      vv?.removeEventListener("resize", check);
      window.removeEventListener("resize", check);
      document.removeEventListener("focusin", check);
      document.removeEventListener("focusout", check);
    };
  }, [isDesktop]);
  const {
    theme,
    resolvedTheme,
    setTheme,
    notifyShowContentForAccount,
    isThreadMuted,
    toggleThreadMuted,
    chat,
  } = usePreferences();

  const initialDeepLink = useMemo<ParsedDeepLink>(() => {
    if (typeof window === "undefined") return { tab: "threads", threadId: null, itemId: null };
    return parseInitialDeepLink(window.location.pathname, window.location.search, window.location.hash);
  }, []);

  const authStoreRef = useRef<WebLocalStore | null>(null);
  const keyStoreRef = useRef<DeviceKeyStore | null>(null);
  const recoverySyncRef = useRef<RecoverySyncKeyStore | null>(null);
  const getAuthStore = useCallback((): WebLocalStore => {
    if (authServices?.authStore) return authServices.authStore;
    if (!authStoreRef.current) authStoreRef.current = new IndexedDbLocalStore();
    return authStoreRef.current;
  }, [authServices]);
  const getKeyStore = useCallback((): DeviceKeyStore => {
    if (authServices?.keyStore) return authServices.keyStore;
    if (!keyStoreRef.current) keyStoreRef.current = new WebDeviceKeys();
    return keyStoreRef.current;
  }, [authServices]);
  const getRecoverySync = useCallback((): RecoverySyncKeyStore => {
    if (authServices?.recoverySync) return authServices.recoverySync;
    if (!recoverySyncRef.current) recoverySyncRef.current = new WebRecoverySyncStore();
    return recoverySyncRef.current;
  }, [authServices]);

  // Validated packaged desktop bridge (when running inside macOS WKWebView host).
  const desktopBridgeRef = useRef<DesktopBridgeDataSource | null>(
    initialSource instanceof DesktopBridgeDataSource ? initialSource : null,
  );
  // If a validated native local bridge opens sign-in, preserve a reference ONLY for returning to that verified bridge.
  const nativeBridgeSourceRef = useRef<BosunDataSource | null>(
    initialSource && initialNativeLocal ? initialSource : null,
  );
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const authEpochRef = useRef(0);
  const bootWithPendingOtpRef = useRef<boolean>(
    !initialSource && !getDesktopBridgeConfig() && Boolean(loadPendingOtp()),
  );

  const [auth, setAuth] = useState<AuthGateState>(() => {
    if (initialSource) {
      if (initialSignedIn === false) {
        return { status: "unauthenticated", notice: null, canRetryRestore: false };
      }
      return { status: "authenticated", source: initialSource, nativeLocal: initialNativeLocal };
    }
    // Keep active pending OTP visible immediately on reload without covering it with a fullscreen check.
    if (bootWithPendingOtpRef.current) {
      return { status: "unauthenticated", notice: null, canRetryRestore: false };
    }
    // Standalone browser Web & packaged desktop bridge BOTH start in `checking` (layout-matched skeleton)
    // so there is ZERO unauthorized workspace flash.
    return { status: "checking" };
  });

  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<MainTab>(initialDeepLink.tab);
  const [activeThreadId, setActiveThreadId] = useState<ThreadId | null>(initialDeepLink.threadId);
  const [focusItemId, setFocusItemId] = useState<string | null>(initialDeepLink.itemId);
  const lastWaitingRef = useRef<string | null>(null);
  const openNextWaitingRef = useRef<() => void>(() => {});
  const [threadListView, setThreadListView] = useState<ThreadListView>(DEFAULT_THREAD_LIST_VIEW);
  const [creatingThread, setCreatingThread] = useState(false);
  const [newThreadProjectKey, setNewThreadProjectKey] = useState<string>();
  /** An open project that has no main chat yet. With one, the open thread says which project it is. */
  const [emptyProjectKey, setEmptyProjectKey] = useStoredState<string | null>(
    "bosun.web.open-project.v1", null, (v): v is string | null => !initialDeepLink.threadId && typeof v === "string");
  const [projectView, setProjectView] = useStoredState<{ key: string; view: ProjectView } | null>(
    "bosun.web.project-view.v1", null, (v): v is { key: string; view: ProjectView } => !initialDeepLink.threadId && isOpenProject(v));
  /** The user wants the main chat on its own, also where the list fits beside it. */
  const [besideHidden, setBesideHidden] = useStoredState("bosun.web.project-list-hidden.v1", false, (v): v is boolean => typeof v === "boolean");
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [incomingTaskId, setIncomingTaskId] = useState<string | null>(null);
  /** The moves on this device that still run or have something to say. The first one that is not away shows. */
  const [linkingId, setLinkingId] = useState<ThreadId | null>(null);
  const [moves, setMoves] = useState<readonly { threadId: ThreadId; resume: boolean; away: boolean }[]>([]);
  const [newThreadFocusSeq, setNewThreadFocusSeq] = useState(0);
  /** The thread that was just started here: the person goes on typing in it. */
  const [startedThreadId, setStartedThreadId] = useState<ThreadId | null>(null);
  const [newThreadPlace, setNewThreadPlace] = useState<string | null>(null);
  /** The draft that the page for a new conversation shows. Each project it was opened from has its own. */
  const [newDraftKey, setNewDraftKey] = useState(NEW_THREAD_DRAFT);
  /** `new` drafts, and what was typed on a project's own pages: `start:` its first message, `thread:` a new Thread in it. */
  const [projectDrafts, setProjectDrafts] = useState<Readonly<Record<string, PaneDraftState>>>({});
  /** The project whose main chat is being created, or could not be created completely. */
  const [projectStart, setProjectStart] = useState<{ key: string; failed: boolean } | null>(null);
  const [inAppBanners, setInAppBanners] = useState<LocalNotificationBanner[]>([]);
  const seenAttentionIdsRef = useRef<Set<string> | null>(null);
  const [settingsSubpage, setSettingsSubpage] = useState<SettingsSubpage>({ kind: "root" });
  const [mapPlace, setMapPlace] = useState<MapPlace | null>(null);
  const [taskCenterRequest, setTaskCenterRequest] = useState<{ tool: ProjectTool; seq: number } | null>(null);
  const [desktopSettings, setDesktopSettings] = useState<{
    section: DesktopSettingsSection;
    machineId?: string;
  } | null>(() =>
    initialDeepLink.settingsSection ? { section: initialDeepLink.settingsSection } : null,
  );

  // Shared Usage toolbar & view state so DesktopTopBar owns the single UsageBar cleanly
  const [usageTab, setUsageTab] = useState<UsageViewTab>("cost");
  const [usageRange, setUsageRange] = useState<UsageRange>("30d");
  const [usageMachineId, setUsageMachineId] = useState<MachineId | null>(null);
  const [usageRuntime, setUsageRuntime] = useState<RuntimeLabel | null>(null);
  const [usageAccount, setUsageAccount] = useState<string | null>(null);
  const usageRefresh = useUsageRefresh("source" in auth ? auth.source : null);

  // Desktop-specific workspace chrome states (`apps/client/src/AppShell.tsx` & `apps/client/src/data/split.ts`)
  const [sidebarOpen, setSidebarOpen] = useStoredState("bosun.web.sidebar-open.v1", true, (value): value is boolean => typeof value === "boolean");
  const [detailsOpen, setDetailsOpen] = useState(false);
  /** The thread whose terminal panel is open under it. It closes once another thread is on screen. */
  const [terminalThread, setTerminalThread] = useState<ThreadId | null>(null);
  const threadOnScreen = useRef<ThreadId | null>(null);
  threadOnScreen.current = null;
  const [panels, setPanels] = useState<Readonly<Record<ThreadId, PanelLayout>>>({});
  /** The pages over a thread on a phone, the last on top. */
  const [phonePages, setPhonePages] = useState<readonly PhoneTab[]>([]);
  useEffect(() => setPhonePages([]), [activeThreadId]);
  const [rightChildFocusSeq, setRightChildFocusSeq] = useState(0);
  const [subtaskNotice, setSubtaskNotice] = useState<{ parentThreadId: ThreadId; message: string } | null>(null);
  const [mobileReturnParentId, setMobileReturnParentId] = useState<ThreadId | null>(null);
  const [mobileArtifact, setMobileArtifact] = useState<{ threadId: ThreadId; artifactId: string } | null>(null);
  const [artifactLoadByKey, setArtifactLoadByKey] = useState<
    Record<string, { loading: boolean; error: string | null }>
  >({});
  const artifactLoadSeqRef = useRef(0);
  const [findOpen, setFindOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [connectMachineOpen, setConnectMachineOpen] = useState(false);
  const [localMachineOpen, setLocalMachineOpen] = useState(false);
  const [handoverOpen, setHandoverOpen] = useState(false);
  /** The next session starts on this computer, right after its agents were set up. */
  const [startOnMachineId, setStartOnMachineId] = useState<string>();
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false);
  const [history, setHistory] = useState<ThreadId[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  // Sync auth state when a caller/test swaps `initialSource` (e.g., account switch).
  useEffect(() => {
    if (!initialSource) return;
    if (initialSignedIn === false) {
      setAuth({ status: "unauthenticated", notice: null, canRetryRestore: false });
      return;
    }
    setAuth(prev =>
      prev.status === "authenticated" && prev.source === initialSource && prev.nativeLocal === initialNativeLocal
        ? prev
        : { status: "authenticated", source: initialSource, nativeLocal: initialNativeLocal },
    );
  }, [initialSource, initialSignedIn, initialNativeLocal]);

  // Boot validation: packaged Mac desktop bridge OR strictly validated standalone Web session restore.
  useEffect(() => {
    if (initialSource) return;
    let cancelled = false;
    const myEpoch = ++authEpochRef.current;
    const keepPendingOtpVisible = restoreAttempt === 0 && bootWithPendingOtpRef.current;
    if (!keepPendingOtpVisible) {
      setAuth({ status: "checking" });
    }

    const runBootAuth = async () => {
      // 1. Packaged Mac native desktop bridge ONLY when present AND validated live against loopback `/api/desktop/state`.
      const bridgeCfg = getDesktopBridgeConfig();
      if (bridgeCfg) {
        try {
          const snapshot = await validateDesktopBridgeConfig(bridgeCfg, {
            ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          });
          if (cancelled || authEpochRef.current !== myEpoch) return;
          const ds = new DesktopBridgeDataSource(bridgeCfg, snapshot, {
            ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          });
          ds.startEvents();
          desktopBridgeRef.current = ds;
          const authKind = ds.authStateKind();
          if (authKind === "signed_out") {
            nativeBridgeSourceRef.current = null;
            setAuth({ status: "unauthenticated", notice: ds.signInNotice(), canRetryRestore: false });
            return;
          }
          const refusal = ds.accountRefusal();
          if (refusal) {
            nativeBridgeSourceRef.current = null;
            setAuth({ status: "unauthenticated", notice: refusal.message, canRetryRestore: false });
            return;
          }
          const isLocalOnly = authKind === "local_only";
          nativeBridgeSourceRef.current = isLocalOnly ? ds : null;
          setAuth({ status: "authenticated", source: ds, nativeLocal: isLocalOnly });
          return;
        } catch {
          if (cancelled || authEpochRef.current !== myEpoch) return;
          desktopBridgeRef.current = null;
          nativeBridgeSourceRef.current = null;
          setAuth({
            status: "unauthenticated",
            notice: "桌面桥接验证失败，请登录 Bosun 账号。",
            canRetryRestore: true,
          });
          return;
        }
      }

      // 2. Standalone browser Web (mobile/PWA & desktop width): strictly require validated real session.
      const allowLoopback = authServices?.allowInsecureLoopback ?? isLoopbackBrowserOrigin();
      const restored = await restoreValidatedWebSession({
        authStore: getAuthStore(),
        ...(authServices?.resolveAccountStore ? { resolveAccountStore: authServices.resolveAccountStore } : {}),
        keyStore: getKeyStore(),
        allowInsecureLoopback: allowLoopback,
        ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
        ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
        ...(authServices?.authTimeoutMs ? { authTimeoutMs: authServices.authTimeoutMs } : {}),
      });
      if (cancelled || authEpochRef.current !== myEpoch) {
        if (restored.ok) restored.session.close();
        return;
      }
      if (restored.ok) {
        clearAllPendingOtp();
        setAuth({
          status: "authenticated",
          source: restored.session,
          nativeLocal: false,
          dataStore: restored.dataStore,
        });
      } else if (!keepPendingOtpVisible) {
        setAuth({
          status: "unauthenticated",
          notice: restored.message ?? null,
          canRetryRestore: restored.canRetry,
        });
      }
    };

    void runBootAuth();
    return () => {
      cancelled = true;
    };
  }, [initialSource, restoreAttempt, authServices, getAuthStore, getKeyStore]);

  const activeSource = auth.status === "authenticated" ? auth.source : null;
  useEffect(() => {
    if (activeThreadId) activeSource?.threadOpened?.(activeThreadId);
  }, [activeSource, activeThreadId]);
  const isNativeLocal = auth.status === "authenticated" && auth.nativeLocal && !auth.source.accountId;

  const accountHandover = useAccountHandover(
    isNativeLocal && activeSource instanceof DesktopBridgeDataSource ? activeSource : null,
  );
  useEffect(() => {
    if (!accountHandover) setHandoverOpen(false);
  }, [accountHandover]);

  // Clear all unsent drafts, attachments, and in-app alerts whenever the authenticated account/source identity changes.
  const activeIdentityKey = activeSource
    ? `${activeSource.mode}:${activeSource.accountId ?? ""}:${activeSource.deviceId ?? ""}`
    : "";
  const workspaceAccountKey = activeIdentityKey || (isNativeLocal ? "native_local" : "anon");
  const workspace = useWorkspaceLayout(workspaceAccountKey);
  const defaultThread = useDefaultThread(auth.status === "authenticated" ? auth.source : null);
  const chosenThreadId = workspace.focusedPane.threadId ?? activeThreadId;
  const chosenThreadMissing = useMissingThread(auth.status === "authenticated" ? auth.source : null, chosenThreadId);

  const changePanel = useCallback((threadId: ThreadId, change: (panel: PanelLayout) => PanelLayout) => {
    setPanels(prev => ({ ...prev, [threadId]: change(prev[threadId] ?? CLOSED_PANEL) }));
  }, []);

  const terminals = useMemo(() => activeSource ? new Terminals(activeSource) : undefined, [activeSource]);
  useEffect(() => () => terminals?.dispose(), [terminals]);
  useEffect(() => {
    if (terminalThread !== null && terminalThread !== threadOnScreen.current) setTerminalThread(null);
  });
  /** A thread shows its terminals under it or in the right panel, never in both. */
  const toggleTerminal = useCallback(() => {
    const threadId = threadOnScreen.current;
    if (!threadId) return;
    changePanel(threadId, panel => closeTab(panel, "terminal"));
    setTerminalThread(open => (open === threadId ? null : threadId));
  }, [changePanel]);

  // The terminal and the search in the thread belong to the thread, so an expanded panel makes room for them.
  useEffect(() => {
    if (terminalThread === null && !findOpen) return;
    setPanels(prev => Object.fromEntries(Object.entries(prev).map(([id, panel]) => [id, restoreMain(panel)])));
  }, [terminalThread, findOpen]);

  const resetTransientUi = useCallback(() => {
    setStartOnMachineId(undefined);
    setDesktopSettings(null);
    setPaletteOpen(false);
    setConnectMachineOpen(false);
    setDetailsOpen(false);
    setTerminalThread(null);
    setPanels({});
    setSubtaskNotice(null);
    setMoves([]);
    setMobileReturnParentId(null);
    setMobileArtifact(null);
    artifactLoadSeqRef.current += 1;
    setArtifactLoadByKey({});
    setFindOpen(false);
    setCreatingThread(false);
    setProjectDrafts({});
    setProjectStart(null);
    setThreadListView(DEFAULT_THREAD_LIST_VIEW);
    workspace.clearDrafts();
    setInAppBanners([]);
    seenAttentionIdsRef.current = null;
    setSettingsSubpage({ kind: "root" });
    setTaskCenterRequest(null);
  }, [workspace.clearDrafts]);

  const prevIdentityKeyRef = useRef<string>(activeIdentityKey);
  useEffect(() => {
    if (prevIdentityKeyRef.current !== activeIdentityKey) {
      prevIdentityKeyRef.current = activeIdentityKey;
      setProjectDrafts({});
      setProjectStart(null);
      setThreadListView(DEFAULT_THREAD_LIST_VIEW);
      setConnectMachineOpen(false);
      workspace.clearDrafts();
      setPanels({});
      setSubtaskNotice(null);
      setMoves([]);
      setMobileReturnParentId(null);
      setMobileArtifact(null);
      artifactLoadSeqRef.current += 1;
      setArtifactLoadByKey({});
      setInAppBanners([]);
      seenAttentionIdsRef.current = null;
    }
  }, [activeIdentityKey, workspace.clearDrafts]);

  // A rejected session keeps its notes, like its history. Only signing out erases them.
  const accountStore =
    activeSource instanceof DesktopBridgeDataSource
      ? activeSource.accountSettings
      : auth.status === "authenticated"
        ? auth.dataStore
        : undefined;
  useDraftSyncOff(activeSource ?? undefined, chat.syncDrafts);
  // The desktop app can sign in or out while its source stays the same.
  const notesAccount = activeSource?.accountId ?? "";
  const latestAccount = useRef(notesAccount);
  latestAccount.current = notesAccount;
  useEffect(
    () => (activeSource ? openDiffNotes(notesAccount, accountStore) : undefined),
    [activeSource, notesAccount, accountStore],
  );
  // Before an open artifact asks what its page kept.
  useLayoutEffect(
    () => (activeSource ? openArtifactStorage(notesAccount, accountStore) : undefined),
    [activeSource, notesAccount, accountStore],
  );

  useLayoutEffect(
    () => (activeSource ? openAnnotations(notesAccount, accountStore) : undefined),
    [activeSource, notesAccount, accountStore],
  );

  useReplacementSync(activeSource);

  const latestWorkspace = useRef(workspace);
  latestWorkspace.current = workspace;
  useEffect(() => {
    if (!activeSource) return;
    // The desktop app keeps its page's own storage, also without an account.
    const store = accountStore
      ?? browserDraftStore(activeSource instanceof DesktopBridgeDataSource ? window.localStorage : window.sessionStorage);
    return openDrafts(notesAccount, store, entries => {
      const { layout, focusedPane, updatePaneDraft } = latestWorkspace.current;
      const panes = new Set(["right-split", ...layout.desktops.flatMap(d => d.panes.map(p => p.id))]);
      return entries.map(entry => {
        const draft = restoredDraft(entry);
        const at = entry.id.indexOf("::");
        if (at > 0 && entry.threadId) {
          const paneId = panes.has(entry.id.slice(0, at)) ? entry.id.slice(0, at) : focusedPane.id;
          updatePaneDraft(paneId, entry.threadId, cur => joinDrafts(draft, cur));
          const id = paneDraftKey(paneId, entry.threadId);
          return id === entry.id ? entry : { ...entry, id };
        }
        setProjectDrafts(prev => putDraftBack(prev, entry.id, draft));
        return entry;
      });
    }, activeSource instanceof DesktopBridgeDataSource && accountStore ? browserDraftStore(window.localStorage) : undefined);
  }, [activeSource, notesAccount, accountStore]);
  useEffect(() =>
    keepDrafts({
      ...Object.fromEntries(Object.entries(workspace.paneDrafts).map(([key, draft]) =>
        [key, keptDraft(draft, key.slice(key.indexOf("::") + 2))])),
      ...Object.fromEntries(Object.entries(projectDrafts).map(([key, draft]) => [key, keptDraft(draft)])),
    }));

  // A thread that moved has no composer any more, whoever moved it. What was typed for it belongs to its successor.
  useEffect(() => {
    if (!activeSource) return;
    const next = new Map<ThreadId, ThreadId>();
    const written = Object.keys(workspace.paneDrafts).map(key => key.slice(key.indexOf("::") + 2));
    for (const from of new Set([...written, ...threadsWithDiffNotes()])) {
      const seen = new Set([from]);
      let last = from;
      for (;;) {
        const summary = activeSource.thread(last)?.summary;
        const to = summary && successorOf(summary);
        if (!to || seen.has(to) || !activeSource.thread(to)) break;
        seen.add(to);
        last = to;
      }
      if (last !== from) next.set(from, last);
    }
    if (next.size > 0) {
      workspace.moveDrafts(next);
      moveDiffNotes(next);
    }
  });

  // Real local incoming alert feed: surfaces newly arrived attention items (respecting per-account thread mute
  // and `notifyShowContent` privacy setting) without spamming on initial boot or sending plaintext remotely.
  useEffect(() => {
    if (!activeSource || !activeIdentityKey) return;
    const items = activeSource.attentionItems();
    if (seenAttentionIdsRef.current === null) {
      seenAttentionIdsRef.current = new Set(items.map(i => i.id));
      return;
    }
    const visibleThreadIds = new Set<ThreadId>();
    // The page of a project without a main chat covers the thread that was open before.
    const covered = emptyProjectKey !== null
      && projectHomesOf(activeSource).byKey.has(emptyProjectKey);
    if (!desktopSettings && !creatingThread && tab === "threads" && !covered) {
      if (isDesktop) {
        const allT = activeSource.threads();
        const topT = allT.filter(t => !t.parentThreadId);
        const fallbackId = topT.find(t => !t.archived)?.id ?? topT[0]?.id ?? allT[0]?.id ?? null;
        for (const pane of workspace.activeDesktop.panes) {
          const tid = pane.threadId ?? activeThreadId ?? fallbackId;
          if (tid) visibleThreadIds.add(tid);
        }
        const focusedTid = workspace.focusedPane.threadId ?? activeThreadId ?? fallbackId;
        const panel = focusedTid ? panels[focusedTid] : undefined;
        const shown = panel?.open ? activeTab(panel) : undefined;
        if (shown?.kind === "child") visibleThreadIds.add(shown.threadId);
      } else if (activeThreadId) {
        visibleThreadIds.add(activeThreadId);
      }
    }
    const seen = seenAttentionIdsRef.current;
    const fresh: LocalNotificationBanner[] = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (isThreadMuted(activeIdentityKey, item.threadId)) continue;
      if (visibleThreadIds.has(item.threadId)) continue;
      fresh.push({
        id: item.id,
        threadId: item.threadId,
        itemId: item.itemId,
        title: item.threadTitle || item.title,
        body: item.subtitle || item.title,
        ask: item.kind === "task_request" ? "等你接受" : `等你${waitingWord(item)}`,
        ts: item.ts,
      });
    }
    const activeIds = new Set(items.map(i => i.id));
    setInAppBanners(prev => {
      const kept = prev.filter(
        b => b.itemId === undefined || (activeIds.has(b.id) && !isThreadMuted(activeIdentityKey, b.threadId!)),
      );
      if (fresh.length === 0) {
        return kept.length === prev.length ? prev : kept;
      }
      const next = [...fresh, ...kept];
      return next.slice(0, 3);
    });
  }, [
    activeSource,
    activeIdentityKey,
    tick,
    isDesktop,
    isThreadMuted,
    desktopSettings,
    creatingThread,
    tab,
    emptyProjectKey,
    activeThreadId,
    workspace.activeDesktop.panes,
    workspace.focusedPane.threadId,
    panels,
  ]);

  // Explicit Sign-Out: closes live session immediately, clears persisted session + device keys +
  // signed-out account store, and NEVER silently retains an active workspace on cleanup failure.
  const handleSignOut = useCallback(async () => {
    authEpochRef.current += 1;
    const current = auth.status === "authenticated" ? auth : null;
    resetTransientUi();
    clearDiffNotes();
    // Without an account nobody signs out: the drafts wait for the next time the app is used that way.
    if (activeSource?.accountId) clearDrafts();
    clearRecentFiles();
    clearPictures();
    clearKept();
    clearFilePreviews();
    setActiveThreadId(null);
    setFocusItemId(null);
    setTab("threads");

    if (current) {
      const desktopSource = current.source instanceof DesktopBridgeDataSource ? current.source : null;
      if (current.nativeLocal && !current.source.accountId) {
        // Native local user clicked "登录以同步到其他设备": open SignInScreen while keeping validated bridge return option.
        if (desktopSource) {
          desktopBridgeRef.current = desktopSource;
        }
        nativeBridgeSourceRef.current = current.source;
        setAuth({ status: "unauthenticated", notice: null, canRetryRestore: false });
        return;
      }

      if (desktopSource) {
        desktopBridgeRef.current = desktopSource;
        nativeBridgeSourceRef.current = null;
        // The workspace goes first: it would call its lists unreadable while the app closes the connection.
        setAuth({ status: "unauthenticated", notice: "正在退出登录…", canRetryRestore: false });
        let signOutError: string | null = null;
        try {
          await desktopSource.signOutDesktop();
        } catch (err) {
          signOutError =
            err instanceof Error && err.message
              ? `退出登录清理未完成：${err.message}`
              : "退出登录清理未完成，请重试。";
        }
        const notice = signOutError ?? "已退出登录。这台电脑上的会话都还在，不登录也能继续使用，换一个账号登录不会看到它们。";
        setAuth(prev => (prev.status === "unauthenticated" ? { ...prev, notice } : prev));
        return;
      }

      const relayUrl = current.source.relayUrl;
      const signingOutAccountId = current.source.accountId;
      const signingOutDeviceId = current.source.deviceId;
      const allowLoopback = authServices?.allowInsecureLoopback ?? isLoopbackBrowserOrigin();
      nativeBridgeSourceRef.current = null;
      // Transition out of the workspace immediately so an active session is never retained.
      setAuth({ status: "unauthenticated", notice: "正在退出登录…", canRetryRestore: false });
      // The server only takes this phone off its notifications while the session is still open.
      await mobilePushFor(current.source)?.signOut();
      current.source.close?.();

      if (!initialSource && relayUrl && signingOutAccountId && signingOutDeviceId) {
        try {
          const validated = validateRelayUrl(relayUrl, allowLoopback);
          await recordTrackedSelfDevice(
            getRecoverySync(),
            validated.socketUrl,
            signingOutAccountId,
            signingOutDeviceId,
          );
        } catch {
          // Best-effort tracking of the departing browser device ID.
        }
      }

      let cleanupError: string | null = null;
      if (!initialSource) {
        // Signing in to this account again is the same device then. A removed one stays out.
        if (relayUrl && signingOutAccountId) {
          try {
            const { socketUrl } = validateRelayUrl(relayUrl, allowLoopback);
            const device = await loadDeviceKeys(getKeyStore(), true);
            await saveAccountDevice(getRecoverySync(), socketUrl, signingOutAccountId, device);
          } catch {
            // The next sign-in uses new keys.
          }
        }
        try {
          await clearPersistedWebSession(getAuthStore(), getKeyStore(), current.dataStore);
        } catch (err) {
          cleanupError =
            err instanceof Error && err.message
              ? `退出登录时未能完全清除本地凭据：${err.message}`
              : "退出登录时未能完全清除本地会话或设备密钥，请重试或清除站点数据。";
        }
      }
      if (relayUrl) {
        try {
          const client = new WebAccountClient({
            relayUrl,
            allowInsecureLoopback: allowLoopback,
            ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
            ...(authServices?.openSocket ? { openSocket: authServices.openSocket } : {}),
          });
          await client.signOut();
        } catch {
          // Best-effort server cookie sign-out; local session & device keys have been handled above.
        }
      }
      setAuth({
        status: "unauthenticated",
        notice: cleanupError ?? "已退出登录。",
        canRetryRestore: false,
      });
      return;
    }
    nativeBridgeSourceRef.current = null;
    setAuth({ status: "unauthenticated", notice: "已退出登录。", canRetryRestore: false });
  }, [auth, activeSource, initialSource, resetTransientUi, getAuthStore, getKeyStore, getRecoverySync, authServices]);

  const [leftCopies, setLeftCopies] = useState<LeftCopies | null>(null);
  const refreshLeftCopies = useCallback(async () => {
    const desktop = desktopBridgeRef.current;
    setLeftCopies(desktop
      ? desktop.leftCopies() ?? null
      : await loadLeftCopies(getAuthStore(), authServices?.resolveAccountStore).catch(() => null));
  }, [getAuthStore, authServices]);
  const signedOut = auth.status === "unauthenticated";
  useEffect(() => {
    if (!signedOut) return;
    const desktop = desktopBridgeRef.current;
    if (!initialSource || desktop) void refreshLeftCopies();
    if (!initialSource && !desktop) {
      void loadLeftNotice(getAuthStore()).then(notice => {
        if (notice) setAuth(prev => (prev.status === "unauthenticated" && prev.notice === null ? { ...prev, notice } : prev));
      }, () => {});
    }
    return desktop?.subscribe(event => { if (event.type === "threads") void refreshLeftCopies(); });
  }, [signedOut, initialSource, refreshLeftCopies, getAuthStore]);

  // Subscribe to active source data updates AND runtime auth rejections (`4401`/`4403`/`revoked`/`disabled`).
  useEffect(() => {
    if (!activeSource) return;
    return activeSource.subscribe(event => {
      if (event.type === "auth_error") {
        // The desktop app keeps its window connected to itself, and signs in again over the same connection.
        const desktop = activeSource instanceof DesktopBridgeDataSource;
        if (desktop) {
          desktopBridgeRef.current = activeSource;
          nativeBridgeSourceRef.current = null;
        } else {
          activeSource.close?.();
        }
        resetTransientUi();
        setActiveThreadId(null);
        setFocusItemId(null);
        setTab("threads");
        const showSignIn = () => setAuth({
          status: "unauthenticated",
          notice: event.message || "登录授权已失效，请重新登录。",
          canRetryRestore: false,
        });
        showSignIn();
        // Only the login ends here. What is stored of the account stays until the person deletes it.
        if (!initialSource && !desktop) void leaveRefusedAccount(getAuthStore(), activeSource.accountId, event.message).then(refreshLeftCopies);
        return;
      }
      // The answer that is on the screen follows its text itself.
      if (event.type === "text") return;
      setTick(t => t + 1);
    });
  }, [activeSource, initialSource, resetTransientUi, getAuthStore, refreshLeftCopies]);

  useEffect(() => (activeSource ? attachMobilePush(activeSource) : undefined), [activeSource]);

  // Updates pending route state only; auth gate still blocks workspace rendering until authenticated.
  const followRoute = useCallback((route: ParsedDeepLink) => {
    setTab(route.tab);
    setCreatingThread(false);
    setActiveThreadId(route.threadId);
    setFocusItemId(route.itemId);
  }, []);

  // `bosun://` links that iOS hands to the installed app.
  useEffect(() => {
    const shell = mobileShell();
    if (!shell) return;
    return shell.on("app.link", event => {
      const route = mobileLinkRoute(event.url);
      if (route) followRoute(parseInitialDeepLink("/", "", `#${route}`));
    });
  }, [followRoute]);
  useEffect(() => {
    void mobileShell()?.call("app.theme", { preference: theme, dark: resolvedTheme === "dark" }).catch(() => {});
  }, [theme, resolvedTheme]);

  // Listen to Service Worker push notification deep-link messages (`/thread/:id?item=:item`)
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const sw = navigator.serviceWorker;
    if (!sw || typeof sw.addEventListener !== "function") return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type === "bosun:navigate" && typeof data.url === "string") {
        const parsedUrl = new URL(data.url, window.location.origin);
        followRoute(parseInitialDeepLink(parsedUrl.pathname, parsedUrl.search, parsedUrl.hash));
      }
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener?.("message", onMessage);
  }, [followRoute]);

  // Set below, where the projects are known.
  const openNewThreadRef = useRef<() => void>(() => {});
  const afterMoveRef = useRef<(from: ThreadId, to: ThreadId, follow: boolean) => void>(() => {});

  // The search works in every layout, the other keys where there is a window with panes.
  useEffect(() => {
    if (!activeSource) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const pressed = (id: ShortcutId) => isShortcut(e, id);
      const inThread = !desktopSettings && tab === "threads" && !creatingThread;
      /** Opens a menu that belongs to the page on the screen by its own button. */
      const open = (testId: string) => {
        const pane = document.querySelector(`[data-thread-id="${workspace.focusedPane.threadId ?? activeThreadId}"]`) ?? document;
        const button = pane.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
        if (!button || button.disabled) return;
        e.preventDefault();
        button.click();
      };
      if (pressed("search") && !desktopSettings) {
        e.preventDefault();
        setPaletteOpen(v => !v);
        return;
      }
      if (!isDesktop) return;
      if (pressed("new-thread")) {
        e.preventDefault();
        openNewThreadRef.current();
      } else if (pressed("settings")) {
        e.preventDefault();
        setPaletteOpen(false);
        setDesktopSettings(prev => (prev ? null : { section: "chat" }));
      } else if (pressed("sidebar") && !desktopSettings) {
        e.preventDefault();
        setSidebarOpen(v => !v);
      } else if (pressed("split") && inThread) {
        const allT = activeSource.threads();
        const topT = allT.filter(t => !t.parentThreadId);
        const targetId =
          workspace.focusedPane.threadId ??
          activeThreadId ??
          topT.find(t => !t.archived)?.id ??
          topT[0]?.id ??
          allT[0]?.id ??
          null;
        if (targetId) {
          e.preventDefault();
          changePanel(targetId, togglePanel);
        }
      } else if (pressed("terminal") && inThread) {
        e.preventDefault();
        toggleTerminal();
      } else if (pressed("close-split") && inThread) {
        const allT = activeSource.threads();
        const topT = allT.filter(t => !t.parentThreadId);
        const targetId =
          workspace.focusedPane.threadId ??
          activeThreadId ??
          topT.find(t => !t.archived)?.id ??
          topT[0]?.id ??
          allT[0]?.id ??
          null;
        if (targetId && panels[targetId]?.open) {
          e.preventDefault();
          changePanel(targetId, panel => (panel.tabs.length > 0 ? closeTab(panel) : hidePanel(panel)));
        }
      } else if (pressed("find") && inThread) {
        e.preventDefault();
        setFindOpen(true);
      } else if (pressed("task-view") && !desktopSettings) {
        const other = otherTaskView();
        if (other) {
          e.preventDefault();
          other.click();
        }
      } else if (pressed("model") && !desktopSettings) {
        open("model-trigger");
      } else if (pressed("voice") && !desktopSettings) {
        open("voice-finish");
        open("voice-start");
      } else if (pressed("project-picker") && creatingThread && !desktopSettings) {
        open("new-thread-project-btn");
        open("new-thread-scratch-only");
      } else if (pressed("scratch") && creatingThread && !desktopSettings) {
        open("new-thread-workspace:scratch");
      } else if (pressed("next-waiting") && !desktopSettings) {
        if (activeSource.attentionItems().length > 0) {
          e.preventDefault();
          openNextWaitingRef.current();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isDesktop,
    activeSource,
    tab,
    creatingThread,
    desktopSettings,
    panels,
    workspace.focusedPane.threadId,
    activeThreadId,
  ]);

  useWindowStatus(activeSource, tab === "threads" && !creatingThread ? workspace.focusedPane.threadId ?? activeThreadId : null, {
    showStatus: chat.statusInTitle,
    announcing: chat.announce,
    quiet: Boolean(desktopSettings) || paletteOpen,
  });

  const closeIncomingTask = useCallback(() => setIncomingTaskId(null), []);

  const attentionCount = useMemo(() => {
    void tick;
    return activeSource ? waitingOf(activeSource).length : 0;
  }, [activeSource, tick]);

  const waitingTasksCount = useMemo(() => {
    void tick;
    return activeSource
      ? buildWorkTasks(workTaskInput(activeSource)).filter(t => t.status === "needs_you").length
      : 0;
  }, [activeSource, tick]);

  // ---- AUTH GATE 1: Delayed Layout-Matched Session Skeleton (ZERO workspace flash) ----
  if (auth.status === "checking") {
    const skeletonVariant =
      hasPersistedSessionHint() || Boolean(getDesktopBridgeConfig()) ? "workspace" : "auth";
    return (
      <SessionCheckSkeleton
        variant={skeletonVariant}
        desktop={isDesktop}
        onRetry={() => {
          bootWithPendingOtpRef.current = false;
          setRestoreAttempt(v => v + 1);
        }}
        onOpenSignIn={() => {
          authEpochRef.current += 1;
          setAuth({ status: "unauthenticated", notice: null, canRetryRestore: true });
        }}
      />
    );
  }

  // ---- AUTH GATE 2: Mandatory Real Sign-In (NO demo/anonymous bypass on standalone Web) ----
  if (auth.status === "unauthenticated") {
    const validatedNativeBridge = nativeBridgeSourceRef.current;
    const activeDesktopBridge = desktopBridgeRef.current;
    return (
      <SignInScreen
        notice={auth.notice}
        {...(leftCopies ? {
          leftCopies: {
            threads: leftCopies.threads,
            remove: async () => {
              await leftCopies.remove();
              setLeftCopies(null);
            },
          },
        } : {})}
        canRetryRestore={auth.canRetryRestore}
        {...(auth.canRetryRestore && !initialSource
          ? {
              onRetryRestore: () => {
                bootWithPendingOtpRef.current = false;
                setRestoreAttempt(v => v + 1);
              },
            }
          : {})}
        {...(authServices ? { authServices } : {})}
        {...(activeDesktopBridge
          ? {
              desktopBridge: activeDesktopBridge,
              onDesktopAuthenticated: bridge => {
                authEpochRef.current += 1;
                clearAllPendingOtp();
                desktopBridgeRef.current = bridge;
                nativeBridgeSourceRef.current = null;
                setAuth({
                  status: "authenticated",
                  source: bridge,
                  nativeLocal: false,
                });
              },
              onUseLocally: async (leaveAccount = false) => {
                if (leaveAccount) await activeDesktopBridge.leaveAccountForLocalUse();
                else await activeDesktopBridge.startLocalUse();
                authEpochRef.current += 1;
                nativeBridgeSourceRef.current = activeDesktopBridge;
                setAuth({ status: "authenticated", source: activeDesktopBridge, nativeLocal: true });
              },
            }
          : {})}
        onAuthenticated={(session, meta) => {
          authEpochRef.current += 1;
          clearAllPendingOtp();
          nativeBridgeSourceRef.current = null;
          setAuth({
            status: "authenticated",
            source: session,
            nativeLocal: false,
            dataStore: meta.dataStore,
          });
        }}
        {...(validatedNativeBridge
          ? {
              onReturnToNativeLocal: () => {
                authEpochRef.current += 1;
                setAuth({
                  status: "authenticated",
                  source: validatedNativeBridge,
                  nativeLocal: !validatedNativeBridge.accountId,
                });
              },
            }
          : {})}
      />
    );
  }

  const source = auth.source;

  const homes = projectHomesOf(source);
  const newThreadProject = newThreadProjectKey ? homes.byKey.get(newThreadProjectKey) : undefined;

  const otherNewDrafts = Object.entries(projectDrafts)
    .filter(([key, draft]) => key !== newDraftKey && isNewDraft(key) && !isEmptyDraft(draft))
    .map(([key, { target }]) => ({
      key,
      label: target ? `还有一份写给 ${[target.machineName, target.workspace === "scratch" || target.scratch ? "临时对话" : target.projectName].filter(Boolean).join(" / ")} 的草稿。` : "还有一份没发送的草稿。",
      onOpen: () => openDraft(key),
    }));

  const tellLater = ({ title, body, ...to }: { title: string; body: string; threadId?: ThreadId; draftKey?: string }) =>
    setInAppBanners(prev => [...prev, { id: `later:${crypto.randomUUID()}`, title, body, ask: "", ts: Date.now(), ...to }].slice(-3));

  const draftProps = (draftKey: string) => {
    const change = (next: (cur: PaneDraftState) => PaneDraftState) =>
      setProjectDrafts(prev => ({ ...prev, [draftKey]: next(prev[draftKey] ?? NO_DRAFT) }));
    const { text, attachments, target } = projectDrafts[draftKey] ?? NO_DRAFT;
    return {
      draft: text,
      onDraftChange: (next: React.SetStateAction<string>) => change(cur => ({ ...cur, text: typeof next === "function" ? next(cur.text) : next })),
      onRestoreDraft: ({ target: meant, message, late, ...unsent }: UnsentDraft & { target: DraftTarget | undefined }) => {
        // What one account wrote never shows in another.
        if (latestAccount.current !== notesAccount) return;
        setProjectDrafts(prev => putDraftBack(prev, draftKey, { ...unsent, target: meant }));
        if (late) tellLater({ title: "新会话没有建成，内容还在草稿里", body: message, draftKey });
      },
      onCreatedLate: (threadId: ThreadId, title: string) => {
        if (latestAccount.current === notesAccount) tellLater({ title: "新会话已建好", body: title, threadId });
      },
      attachments,
      onAttachmentsChange: (next: React.SetStateAction<PendingAttachment[]>) =>
        change(cur => ({ ...cur, attachments: typeof next === "function" ? next(cur.attachments) : next })),
      target,
      onTargetChange: (next: DraftTarget | undefined) => change(cur => ({ ...cur, target: next })),
    };
  };

  const paneDraftProps = (paneId: string, threadId: ThreadId) => {
    const { text, attachments, quotes } = workspace.getPaneDraft(paneId, threadId);
    return {
      draft: text,
      onDraftChange: (next: string) => workspace.setPaneDraftText(paneId, threadId, next),
      onRestoreDraft: ({ message, late, ...unsent }: UnsentDraft) => {
        if (latestAccount.current !== notesAccount) return;
        // The pane can be closed by now.
        const { layout, focusedPane, updatePaneDraft } = latestWorkspace.current;
        const open = paneId === "right-split" || layout.desktops.some(d => d.panes.some(p => p.id === paneId));
        updatePaneDraft(open ? paneId : focusedPane.id, threadId, cur => joinDrafts(unsent, cur));
        if (late) tellLater({ title: "消息没有发送成功，内容还在草稿里", body: message, threadId });
      },
      attachments,
      onAttachmentsChange: (next: React.SetStateAction<PendingAttachment[]>) => workspace.setPaneDraftAttachments(paneId, threadId, next),
      quotes,
      onQuotesChange: (next: React.SetStateAction<DraftQuote[]>) => workspace.setPaneDraftQuotes(paneId, threadId, next),
    };
  };

  /** Opens a main chat, with what was written for it before it existed on this device. */
  const openMainChat = (home: ProjectHome & { chat: ThreadSummary }) => {
    const chatId = home.chat.id;
    openThread(chatId);
    const draftKey = `start:${home.key}`;
    const written = projectDrafts[draftKey];
    // While the first message is on its way, its text is not a draft to send again.
    if (projectStart?.key === home.key && !projectStart.failed) return;
    if (written && (written.text.trim() || written.attachments.length > 0)) {
      const paneId = workspace.focusedPane.id;
      workspace.updatePaneDraft(paneId, chatId, cur => joinDrafts(cur, written));
      setProjectDrafts(({ [draftKey]: _, ...rest }) => rest);
      setSubtaskNotice({
        parentThreadId: chatId,
        message: projectStart?.key === home.key
          ? "项目已经建好对话，但第一条消息没有发送成功。内容还在输入框里，可以重新发送。"
          : "这个项目已经在别处开始了对话。你写的内容还在输入框里。",
      });
    }
    setProjectStart(null);
  };

  /** Opens a thread that was created without what was written for it, and puts that in its composer. */
  const openUnsent = ({ threadId, text, attachments, message, late }: UnsentStart, paneId = workspace.focusedPane.id) => {
    if (late) {
      if (latestAccount.current !== notesAccount) return;
      const { focusedPane, updatePaneDraft } = latestWorkspace.current;
      updatePaneDraft(focusedPane.id, threadId, cur => joinDrafts({ ...NO_DRAFT, text, attachments }, cur));
      tellLater({ title: message ? "新会话已建好，但有内容没有送达" : "已存为待做", body: message ?? threadTitle(text), threadId });
      return;
    }
    if (paneId === workspace.focusedPane.id) openThread(threadId);
    else workspace.assignThreadToPane(paneId, threadId);
    workspace.setPaneDraftText(paneId, threadId, text);
    workspace.setPaneDraftAttachments(paneId, threadId, attachments);
    if (message) setSubtaskNotice({ parentThreadId: threadId, message });
  };

  const openProject = (key: string, view: ProjectView = "chat") => {
    const home = homes.byKey.get(key);
    if (!home) return;
    if (hasChat(home)) openMainChat(home);
    else {
      setDesktopSettings(null);
      setTab("threads");
      setCreatingThread(false);
      setActiveThreadId(null);
      setMobileArtifact(null);
      setEmptyProjectKey(key);
    }
    setProjectView({ key, view });
  };

  const openProjectTool = (threadId: ThreadId, tool: ProjectTool) => {
    const home = homes.ofThread(threadId);
    if (home) {
      openProject(home.key, tool);
      return;
    }
    setTaskCenterRequest(prev => ({ tool, seq: (prev?.seq ?? 0) + 1 }));
    setPaletteOpen(false);
    setFindOpen(false);
    setMobileArtifact(null);
    setDesktopSettings(null);
    setCreatingThread(false);
    setTab("tasks");
  };

  const viewOf = (home: ProjectHome): ProjectView => (projectView?.key === home.key ? projectView.view : "chat");

  const renderProject = (
    home: ProjectHome,
    renderChat: (tabs: React.ReactNode) => React.ReactNode,
    tabsInPage = !isDesktop,
    beside = false,
  ) => (
    <ProjectScreen
      tabsInPage={tabsInPage}
      beside={beside}
      onHideBeside={() => setBesideHidden(true)}
      key={home.key}
      source={source}
      homes={homes}
      home={home}
      view={viewOf(home)}
      desktop={isDesktop}
      onViewChange={view => setProjectView({ key: home.key, view })}
      renderChat={renderChat}
      renderNewThread={(tabs, onClose) => (
        <NewThreadScreen
          source={source}
          home={home}
          tabs={tabs}
          desktop={isDesktop}
          {...draftProps(`thread:${home.key}`)}
          onBack={onClose}
          onCreated={id => openThread(id)}
          onCreatedUnsent={unsent => openUnsent(unsent)}
          onOpenMachineSettings={openMachineSettings}
          onOpenConnectMachine={openConnectMachine}
        />
      )}
      onBack={() => {
        setEmptyProjectKey(null);
        setActiveThreadId(null);
      }}
      onOpenThread={openThreadAt}
      onCreatedUnsent={openUnsent}
      onOpenSubtask={openSubtaskSplit}
      onOpenMachineSettings={() => openMachineSettings()}
      onOpenConnectMachine={openConnectMachine}
    />
  );

  /** A split pane shows a whole project when it holds the project's main chat. */
  const renderPane = (threadId: ThreadId, renderChat: (tabs?: React.ReactNode) => React.ReactNode) => {
    const home = homes.ofChat(threadId);
    return home ? renderProject(home, renderChat, true) : renderChat();
  };

  const renderProjectStart = (home: ProjectHome) =>
    renderProject(home, tabs => (
      // The chat can appear while this page is open: made on another device, or here with a first message that failed.
      hasChat(home) && (projectStart?.key !== home.key || projectStart.failed) ? (
      <OnMount key={home.chat.id} run={() => openMainChat(home)} />
      ) : (
      <NewThreadScreen
        key={`start:${home.key}`}
        source={source}
        project={home}
        tabs={tabs}
        desktop={isDesktop}
        {...draftProps(`start:${home.key}`)}
        onBack={() => setEmptyProjectKey(null)}
        onCreateState={state => setProjectStart(state === "done" ? null : { key: home.key, failed: state === "failed" })}
        onCreated={id => openThread(id)}
        onCreatedUnsent={unsent => openUnsent(unsent)}
        onOpenMachineSettings={openMachineSettings}
        onOpenConnectMachine={openConnectMachine}
      />
      )
    ));

  const incomingTaskDialog = incomingTaskId && (
    <IncomingTaskDialog key={incomingTaskId} taskId={incomingTaskId} source={source} onClose={closeIncomingTask} />
  );
  const openMove = (threadId: ThreadId, resume = false) =>
    setMoves(prev => [...prev.filter(m => m.threadId !== threadId), { threadId, resume, away: false }]);
  const linkAction = (thread: ThreadSummary | null | undefined) =>
    linkChoices(source, homes, thread).length > 0 ? () => setLinkingId(thread!.id) : undefined;
  afterMoveRef.current = (from, to, follow) => {
    setMoves(prev => prev.filter(m => m.threadId !== from));
    if (follow) {
      setDesktopSettings(null);
      openThread(to);
      return;
    }
    const current = isDesktop ? (workspace.focusedPane.threadId ?? activeThreadId) : activeThreadId;
    if (tab === "threads" && !creatingThread && !emptyProjectKey && current === from) {
      openThread(to);
      // The user may be on another page of the project.
      setProjectView(projectView);
    }
  };
  const frontMove = moves.find(m => !m.away);
  // The key keeps running moves alive when the page around them changes, for example to the settings.
  const moveDialogs = (
    <React.Fragment key="moves">
      {moves.map(({ threadId, resume, away }) => (
        <MoveThreadDialog
          key={`${threadId}:${resume}`}
          source={source}
          homes={homes}
          threadId={threadId}
          resume={resume}
          away={away}
          hidden={threadId !== frontMove?.threadId}
          onAwayChange={next =>
            setMoves(prev => {
              const move = prev.find(m => m.threadId === threadId);
              // One that comes back waits behind the window that is open.
              return !move || move.away === next ? prev : [...prev.filter(m => m !== move), { ...move, away: next }];
            })
          }
          onClose={() => setMoves(prev => prev.filter(m => m.threadId !== threadId))}
          onMoved={(to, follow) => afterMoveRef.current(threadId, to, follow)}
        />
      ))}
      {linkingId && <ThreadLinksDialog source={source} homes={homes} threadId={linkingId} onClose={() => setLinkingId(null)} />}
    </React.Fragment>
  );

  const newProjectDialog = newProjectOpen && (
    <NewProjectDialog
      source={source}
      homes={homes}
      onClose={() => setNewProjectOpen(false)}
      onOpenProject={key => {
        setNewProjectOpen(false);
        openProject(key);
      }}
      onCreated={id => {
        setNewProjectOpen(false);
        openThread(id);
      }}
    />
  );

  const openThread = (threadId: ThreadId, itemId?: string, pushHistory = true) => {
    const incoming = incomingTaskAt(source, threadId, itemId);
    if (incoming) {
      setIncomingTaskId(incoming);
      return;
    }
    setStartedThreadId(null);
    setTab("threads");
    setCreatingThread(false);
    setStartOnMachineId(undefined);
    setEmptyProjectKey(null);
    // Opening a main chat always lands on the conversation. A tool view is chosen after this call.
    setProjectView(null);
    setActiveThreadId(threadId);
    setFocusItemId(itemId ?? null);
    setSubtaskNotice(null);
    setMobileReturnParentId(null);
    setMobileArtifact(null);
    artifactLoadSeqRef.current += 1;
    setArtifactLoadByKey({});
    setFindOpen(false);
    workspace.assignThreadToFocusedPane(threadId, itemId ?? null);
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

  /** Goes on from the item it opened last, so that every item gets its turn. */
  const openNextWaiting = () => {
    const items = source.attentionItems();
    const last = items.findIndex(item => item.id === lastWaitingRef.current);
    const next = items[(last + 1) % items.length];
    if (!next) return;
    lastWaitingRef.current = next.id;
    openThread(next.threadId, next.itemId);
  };
  openNextWaitingRef.current = openNextWaiting;

  const openThreadAt = (threadId: ThreadId, itemId?: string) => openThread(threadId, itemId);
  const openStarted = (threadId: ThreadId) => {
    openThread(threadId);
    setStartedThreadId(threadId);
  };

  const triggerArtifactPreviewLoad = (targetThreadId: ThreadId, artifactId: string) => {
    if (!source.loadArtifactPreview) return;
    const snap = source.thread(targetThreadId);
    const art = snap?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
    if (!art || art.state !== "active" || art.previewHtml || art.previewText) return;
    const key = `${targetThreadId}:${artifactId}`;
    const generation = artifactLoadSeqRef.current;
    setArtifactLoadByKey(prev => ({ ...prev, [key]: { loading: true, error: null } }));
    void source
      .loadArtifactPreview(targetThreadId, artifactId)
      .then(() => {
        if (artifactLoadSeqRef.current !== generation) return;
        setArtifactLoadByKey(prev => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      })
      .catch(err => {
        if (artifactLoadSeqRef.current !== generation) return;
        const message = err instanceof Error && err.message ? err.message : "无法加载产物内容，请稍后重试。";
        setArtifactLoadByKey(prev => ({ ...prev, [key]: { loading: false, error: message } }));
      });
  };

  /** Shows a tab in the panel of the thread that is asked about. The panel that already shows that thread keeps it. */
  const openInPanel = (threadId: ThreadId, shown: PanelTab, focusItem?: string) => {
    const allThreads = source.threads();
    const topThreads = allThreads.filter(t => !t.parentThreadId);
    const fallbackId = topThreads.find(t => !t.archived)?.id ?? topThreads[0]?.id ?? allThreads[0]?.id ?? null;
    const mainId = workspace.focusedPane.threadId ?? activeThreadId ?? fallbackId;
    const besideMain = mainId && mainId !== threadId && panels[mainId]?.tabs.some(t => t.kind === "child" && t.threadId === threadId);
    if (!besideMain && !(tab === "threads" && !creatingThread && mainId === threadId)) openThread(threadId, focusItem);
    changePanel(besideMain ? mainId : threadId, panel => openTab(panel, shown));
    setRightChildFocusSeq(v => v + 1);
  };

  const openArtifactPreview = (targetThreadId: ThreadId, artifactId: string) => {
    const snap = source.thread(targetThreadId);
    const art = snap?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
    if (art?.state === "deleted") return;
    triggerArtifactPreviewLoad(targetThreadId, artifactId);

    if (isDesktop) {
      openInPanel(targetThreadId, {
        kind: "artifact",
        threadId: targetThreadId,
        artifactId,
        title: art?.title ?? "产物",
        artifactKind: art?.artifactKind ?? "html",
      }, artifactId);
      return;
    }

    // Mobile (`< 900px`): single-view artifact preview with clean Back/Close to the owning thread.
    setTab("threads");
    setCreatingThread(false);
    setActiveThreadId(targetThreadId);
    setFindOpen(false);
    setMobileArtifact({ threadId: targetThreadId, artifactId });
  };

  const openSubtaskSplit = (parentThreadId: ThreadId, subtask: SubtaskItem) => {
    const resolved = resolveAuthorizedSubtaskChild(source, parentThreadId, subtask);
    if (!resolved.ok) {
      setSubtaskNotice({ parentThreadId, message: resolved.message });
      return;
    }
    setSubtaskNotice(null);
    const { childThreadId } = resolved;

    if (isDesktop) {
      // Keep parent visible on the LEFT without remounting/clearing its draft, scroll, or running state!
      const allThreads = source.threads();
      const topThreads = allThreads.filter(t => !t.parentThreadId);
      const fallbackId = topThreads.find(t => !t.archived)?.id ?? topThreads[0]?.id ?? allThreads[0]?.id ?? null;
      const currentLeftThreadId = workspace.focusedPane.threadId ?? activeThreadId ?? fallbackId;
      const alreadyViewingParent =
        tab === "threads" && !creatingThread && currentLeftThreadId === parentThreadId;
      if (!alreadyViewingParent) {
        openThread(parentThreadId);
      }
      changePanel(parentThreadId, panel => openTab(panel, { kind: "child", threadId: childThreadId, title: subtask.title, runtime: subtask.runtime }));
      setRightChildFocusSeq(v => v + 1);
      void source.markThreadRead?.(childThreadId);
      return;
    }

    // Mobile (`< 900px`): single-view navigation to child while remembering exact parent to return to!
    setTab("threads");
    setCreatingThread(false);
    setMobileArtifact(null);
    setMobileReturnParentId(parentThreadId);
    setActiveThreadId(childThreadId);
    setFocusItemId(null);
    setFindOpen(false);
    void source.markThreadRead?.(childThreadId);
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

  /** The switches of the agents have a page of their own on the desktop, and are on the page of the machine on a phone. */
  const openMachineSettings = (machineId?: string, page: "machines" | "runtimes" = "machines") => {
    if (isDesktop) {
      setPaletteOpen(false);
      setDesktopSettings(machineId ? { section: page, machineId } : { section: page });
      return;
    }
    setTab("settings");
    setCreatingThread(false);
    setSettingsSubpage(machineId ? { kind: "machine", machineId } : { kind: "root" });
  };

  const openConnectMachine = () => {
    setPaletteOpen(false);
    setConnectMachineOpen(true);
  };

  const openDraft = (draftKey: string) => {
    openNewThread();
    setNewThreadProjectKey(projectOfDraft(draftKey));
    setNewDraftKey(draftKey);
  };

  const openNewThread = () => {
    // The project on screen is the most likely one for the next Thread.
    const shownThreadId = isDesktop ? (workspace.focusedPane.threadId ?? activeThreadId) : activeThreadId;
    if (!creatingThread) {
      const key = emptyProjectKey ?? (shownThreadId ? homes.ofThread(shownThreadId)?.key : undefined);
      setNewThreadProjectKey(key);
      setNewDraftKey(newDraftKeyOf(key));
    }
    setDesktopSettings(null);
    setPaletteOpen(false);
    setFindOpen(false);
    setMobileArtifact(null);
    setTab("threads");
    setCreatingThread(true);
    setEmptyProjectKey(null);
    if (!isDesktop) {
      setActiveThreadId(null);
    }
    setNewThreadFocusSeq(n => n + 1);
  };
  openNewThreadRef.current = openNewThread;

  const navigateDesktop = (route: DesktopRoute) => {
    setMapPlace(null);
    if (route === "settings") {
      setPaletteOpen(false);
      setDesktopSettings({ section: "chat" });
      return;
    }
    if (route === "new") {
      openNewThread();
      return;
    }
    setDesktopSettings(null);
    setCreatingThread(false);
    setEmptyProjectKey(null);
    setTab(route);
  };
  const openUsageLimits = () => {
    setUsageTab("limits");
    navigateDesktop("usage");
    if (!isDesktop) setActiveThreadId(null);
  };

  const showTab = (threadId: ThreadId, tab: PhoneTab) => (isDesktop ? openInPanel(threadId, tab) : setPhonePages(pages => [...pages, tab]));
  const panelOpeners: PanelOpeners = {
    openPlan: (threadId, itemId) => {
      const tab = { kind: "plan" as const, threadId, ...(itemId ? { itemId } : {}) };
      // On the phone it stays the same page when something else in it is asked for.
      if (isDesktop) openInPanel(threadId, tab);
      else setPhonePages(pages => [...pages.filter(page => page.kind !== "plan"), tab]);
    },
    showInChat: (threadId, itemId) => {
      setPhonePages([]);
      changePanel(threadId, panel => (panel.expanded || windowWidth < PANEL_DRAWER_BREAKPOINT ? hidePanel(panel) : panel));
      if (!jumpIn(threadId, itemId)) openThread(threadId, itemId);
    },
    openThread: (threadId, itemId) => {
      setPhonePages([]);
      openThread(threadId, itemId);
    },
    ...(source.githubPreviews ? { openGitHub: (threadId, target, inThread = threadId) => showTab(inThread, { ...target, threadId }) } : {}),
    openFile: (threadId, path, line) => showTab(threadId, { kind: "files", threadId, ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}) }),
    openDiff: (threadId, path) => showTab(threadId, { kind: "diff", threadId, ...(path ? { path } : {}) }),
    ...(isDesktop ? { openServer: (threadId, port) => openInPanel(threadId, { kind: "browser", threadId, port }) } : {}),
  };
  const phonePage = isDesktop ? undefined : phonePages.at(-1);

  const withThreadActions = (shell: React.ReactNode) => (
    <PanelOpenersProvider value={panelOpeners}>
    <ThreadActionsProvider
      source={source}
      onOpenProjectSettings={() => {
        setPaletteOpen(false);
        setDesktopSettings({ section: "projects" });
      }}
      onForked={(id, draft) => {
        openThread(id);
        if (draft) workspace.setPaneDraftText(workspace.focusedPane.id, id, draft);
      }}
      onDeleted={id => {
        const { focusedPane } = workspace;
        const open = (focusedPane.threadId ?? activeThreadId) === id;
        for (const pane of workspace.activeDesktop.panes) if (pane.threadId === id) workspace.assignThreadToPane(pane.id, null);
        if (activeThreadId === id) setActiveThreadId(null);
        if (open && isDesktop) openNewThread();
      }}
    >
      {shell}
      {phonePage && <PhoneTabPage source={source} tab={phonePage} onClose={() => setPhonePages(pages => pages.slice(0, -1))} />}
    </ThreadActionsProvider>
    </PanelOpenersProvider>
  );

  // ---- DESKTOP SHELL (`>= 900px`): exact port of original `apps/client/src/AppShell.tsx` ----
  const localMachineOffer = source.localMachineOffer?.();
  const askingLocalMachine = localMachineOpen || localMachineOffer === "ask" || localMachineOffer === "otherAccount";
  const accountDialog =
    askingLocalMachine && source.answerLocalMachineOffer ? (
      <LocalMachineModal
        step={source.localMachine?.()?.step}
        otherAccount={localMachineOffer === "otherAccount"}
        connected={source.connection() === "connected"}
        settled={!localMachineOffer}
        onAnswer={allow =>
          allow && localMachineOffer === "otherAccount" && source.switchLocalMachineAccount
            ? source.switchLocalMachineAccount()
            : source.answerLocalMachineOffer!(allow)
        }
        onOpenChange={setLocalMachineOpen}
      />
    ) : accountHandover && handoverOpen ? (
      <AccountHandoverDialog
        handover={accountHandover}
        onSignIn={() => {
          setHandoverOpen(false);
          void handleSignOut();
        }}
        onClose={() => setHandoverOpen(false)}
      />
    ) : null;

  // Once per computer. Without an account its agents are all there is, so the page waits for them.
  const thisComputer = source.machines().find(m => m.isLocal);
  // Who already has conversations here knows them.
  const usedHere = source.threads().some(t => !thisComputer || t.location.machineId === thisComputer.id);
  if (source.agentSetupPending?.() && !usedHere && !askingLocalMachine && !source.localMachine?.()?.step && (thisComputer || isNativeLocal)) {
    return withThreadActions(
      <div className="bosun-desktop-app" data-testid="bosun-app-shell">
        <AgentSetupPage
          source={source}
          onDone={() => {
            openNewThread();
            setNewThreadProjectKey(undefined);
            setNewDraftKey(NEW_THREAD_DRAFT);
            setStartOnMachineId(thisComputer?.id);
          }}
        />
        {accountDialog}
      </div>
    );
  }

  const notificationBannersOverlay = (
    <>
    <NewDeviceNotice key={activeIdentityKey} source={source} />
    <NotificationBanners
      banners={inAppBanners}
      showContent={notifyShowContentForAccount(activeIdentityKey)}
      onOpen={banner => {
        setInAppBanners(prev => prev.filter(b => b.id !== banner.id));
        setDesktopSettings(null);
        if (banner.threadId) openThread(banner.threadId, banner.itemId);
        else if (banner.draftKey) openDraft(banner.draftKey);
      }}
      onDismiss={id => setInAppBanners(prev => prev.filter(b => b.id !== id))}
      onMuteThread={threadId => {
        toggleThreadMuted(activeIdentityKey, threadId);
        setInAppBanners(prev => prev.filter(b => b.threadId !== threadId));
      }}
    />
    </>
  );

  const connectMachineDialog = (
    <ConnectMachineDialog
      open={connectMachineOpen}
      desktop={isDesktop}
      source={source}
      onClose={() => setConnectMachineOpen(false)}
      {...(!desktopSettings && !(tab === "settings" && !isDesktop)
        ? { onOpenSettings: () => openMachineSettings() }
        : {})}
    />
  );

  if (isDesktop) {
    if (desktopSettings) {
      return withThreadActions(
        <div className="bosun-desktop-app" style={{ flexDirection: "column" }} data-testid="bosun-app-shell">
          <LocalMachineFaultNotice source={source} atTop />
          <DesktopSettingsPage
            source={source}
            accountKey={activeIdentityKey}
            initialSection={desktopSettings.section}
            activeThreadId={activeThreadId}
            {...(desktopSettings.machineId ? { initialMachineId: desktopSettings.machineId } : {})}
            onClose={() => setDesktopSettings(null)}
            onOpenUsage={() => {
              setDesktopSettings(null);
              setCreatingThread(false);
              setTab("usage");
            }}
            onSwitchToSignIn={() => handleSignOut()}
            onOpenConnectMachine={openConnectMachine}
            onOpenThread={id => {
              setDesktopSettings(null);
              openThread(id);
            }}
            {...(accountHandover
              ? { accountHandover: { summary: accountHandoverSummary(accountHandover.state), onOpen: () => setHandoverOpen(true) } }
              : {})}
            {...(pushEnvOverride ? { pushEnvOverride } : {})}
          />
          {moveDialogs}
          {connectMachineDialog}
          {notificationBannersOverlay}
          {accountDialog}
        </div>
      );
    }

    const threads = source.threads();
    const topLevelThreads = threads.filter(t => !t.parentThreadId);
    const defaultThreadId = defaultThread.id;
    const activeDesktop = workspace.activeDesktop;
    const focusedPane = workspace.focusedPane;
    const isMultiPane = activeDesktop.panes.length > 1;
    const showWorkspaceStrip = workspace.layout.desktops.length > 1 || isMultiPane;
    const resolvedFocusedThreadId = (chosenThreadMissing ? null : chosenThreadId) ?? defaultThreadId;
    const emptyProject = emptyProjectKey ? homes.byKey.get(emptyProjectKey) : undefined;
    const effectiveThreadId = emptyProject
      ? null
      : tab === "threads" && !creatingThread
        ? resolvedFocusedThreadId
        : activeThreadId;
    const openHome = effectiveThreadId ? homes.ofChat(effectiveThreadId) : emptyProject;
    const panel = effectiveThreadId ? panels[effectiveThreadId] : undefined;
    const splitOpen = Boolean(panel?.open);
    const panelTab = panel?.open ? activeTab(panel) : undefined;
    const activeRightChildId = panelTab?.kind === "child" ? panelTab.threadId : null;
    const activeRightArtifactId = panelTab?.kind === "artifact" ? panelTab.artifactId : null;
    const panelDrawer = windowWidth < PANEL_DRAWER_BREAKPOINT;
    const panelExpanded = Boolean(panel?.open && panel.expanded) && !panelDrawer;
    const activeSnapshot = effectiveThreadId ? source.thread(effectiveThreadId) ?? null : null;
    const activeThreadSummary = activeSnapshot?.summary ?? null;
    const activeLinkAction = linkAction(activeThreadSummary);
    const activeMovedAway = activeThreadSummary !== null && isThreadMovedOrMoving(source, activeThreadSummary);
    // The earlier part of a thread that moved belongs to the row of the thread that carries on.
    const listedThreadId = threads.find(t => t.earlier?.some(e => e.id === effectiveThreadId))?.id ?? effectiveThreadId;
    const activeMachine = activeThreadSummary
      ? source.machines().find(m => m.id === activeThreadSummary.location.machineId) ?? null
      : null;
    const activeThreadSubtasks = effectiveThreadId
      ? source.subtasks().filter(s => s.parentThreadId === effectiveThreadId)
      : [];
    const desktopRoute: DesktopRoute = creatingThread ? "new" : tab === "settings" ? "threads" : tab;

    const mainW = usageAvailableWidth(windowWidth, sidebarOpen, true, 280);
    // Details of the chat take the place of the list.
    const fitsBeside = Boolean(openHome?.chat) && !isMultiPane && !splitOpen && mainW >= PROJECT_BESIDE_MIN_WIDTH;
    const beside = fitsBeside && !besideHidden;
    const showsNewThread = desktopRoute === "new" || (desktopRoute === "threads" && !effectiveThreadId && !emptyProject && !defaultThread.waiting);
    const detailsBeside = !beside && !isMultiPane && !splitOpen && detailsFitBeside(mainW);
    const showsDetails = desktopRoute === "threads" && detailsOpen && Boolean(activeSnapshot);
    threadOnScreen.current = desktopRoute === "threads" && activeSnapshot ? activeSnapshot.summary.id : null;
    const terminalOpen = terminalThread !== null && terminalThread === threadOnScreen.current;
    const usageStacked = usageToolbarLayout(mainW, sidebarOpen) === "stacked";
    const usageBaseSnap =
      desktopRoute === "usage"
        ? source.usage({ range: usageRange, machineId: null, runtime: null })
        : null;
    const usageCaps = usageBaseSnap?.capabilities ?? {
      ranges: ["24h", "7d", "30d", "90d"] as readonly UsageRange[],
      machineFilter: true,
    };
    const usageController: UsageController = {
      tab: usageTab,
      setTab: setUsageTab,
      range: usageCaps.ranges.includes(usageRange) ? usageRange : (usageCaps.ranges[usageCaps.ranges.length - 1] ?? "30d"),
      setRange: setUsageRange,
      machineId: usageCaps.machineFilter ? usageMachineId : null,
      setMachineId: setUsageMachineId,
      runtime: usageRuntime,
      setRuntime: setUsageRuntime,
      account: usageBaseSnap?.accounts?.some(entry => entry.id === usageAccount) ? usageAccount : null,
      setAccount: setUsageAccount,
      ...usageRefresh,
      onClose: () => {
        setCreatingThread(false);
        setTab("threads");
      },
    };
    const usageAvailableRuntimes: RuntimeLabel[] =
      usageBaseSnap && usageBaseSnap.activeRuntimes.length > 0
        ? usageBaseSnap.activeRuntimes
        : (["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]);

    return withThreadActions(
      <div className="bosun-desktop-app" data-testid="bosun-app-shell">
        {sidebarOpen && (
          <DesktopSidebar
            source={source}
            waitingTasksCount={waitingTasksCount}
            activeRoute={desktopRoute}
            activeThreadId={listedThreadId}
            activeRightChildId={activeRightChildId}
            canGoBack={historyIdx > 0}
            canGoForward={historyIdx >= 0 && historyIdx < history.length - 1}
            onGoBack={goBack}
            onGoForward={goForward}
            onCollapse={() => setSidebarOpen(false)}
            homes={homes}
            activeProjectKey={desktopRoute === "threads" ? openHome?.key ?? null : null}
            onOpenProject={key => openProject(key)}
            onNewProject={() => setNewProjectOpen(true)}
            onNewThread={() => navigateDesktop("new")}
            onOpenSearch={() => setPaletteOpen(true)}
            onSelectThread={(id, itemId) => openThread(id, itemId)}
            onOpenSubtask={openSubtaskSplit}
            onNavigate={navigateDesktop}
            onOpenMachineSettings={openMachineSettings}
            {...(isNativeLocal ? { onSignIn: () => (accountHandover ? setHandoverOpen(true) : void handleSignOut()) } : {})}
            {...(accountHandover ? { signInState: accountHandoverSummary(accountHandover.state) } : {})}
          />
        )}

        <div className="bosun-desktop-main">
          <DesktopTopBar
            sidebarOpen={sidebarOpen}
            activeRoute={desktopRoute}
            thread={activeThreadSummary}
            homes={homes}
            {...(openHome ? { projectName: openHome.name } : {})}
            {...(showsNewThread ? { newThreadPlace } : {})}
            {...(openHome && !isMultiPane && !beside
              ? {
                  projectTabs: (
                    <>
                    <ProjectTabs
                      view={viewOf(openHome)}
                      narrow={windowWidth < 1200}
                      touch={false}
                      onViewChange={view => setProjectView({ key: openHome.key, view })}
                    />
                    {fitsBeside && (
                      <button
                        type="button"
                        className="bosun-chrome-icon-btn"
                        data-testid="project-beside-show"
                        aria-label="在对话右侧显示列表"
                        title="在对话右侧显示列表"
                        onClick={() => setBesideHidden(false)}
                      >
                        <PanelRightOpen size={16} strokeWidth={1.8} />
                      </button>
                    )}
                    </>
                  ),
                }
              : {})}
            detailsOpen={detailsOpen}
            terminalOpen={terminalOpen}
            terminalHistoryOnly={Boolean(activeThreadSummary && withoutProject(activeThreadSummary))}
            splitOpen={splitOpen}
            canGoBack={historyIdx > 0}
            canGoForward={historyIdx >= 0 && historyIdx < history.length - 1}
            onExpandSidebar={() => setSidebarOpen(true)}
            onGoBack={goBack}
            onGoForward={goForward}
            onOpenSearch={() => setPaletteOpen(true)}
            onFindInThread={() => setFindOpen(true)}
            {...(activeLinkAction ? { onLink: activeLinkAction } : {})}
            {...(canMoveThread(source, activeThreadSummary) ? { onMove: () => openMove(activeThreadSummary!.id) } : {})}
            onToggleDetails={() => setDetailsOpen(v => !v)}
            onToggleTerminal={toggleTerminal}
            onToggleSplit={() => effectiveThreadId && changePanel(effectiveThreadId, togglePanel)}
            canAddPane={workspace.canAddPane}
            canAddDesktop={workspace.canAddDesktop}
            onAddSessionPane={() => {
              const used = new Set(activeDesktop.panes.map(p => p.threadId).filter(Boolean));
              const nextThread = topLevelThreads.find(t => !t.archived && !used.has(t.id))?.id ?? effectiveThreadId;
              // Ensure existing primary pane is pinned to the current thread before adding the split pane
              if (!focusedPane.threadId && effectiveThreadId) {
                workspace.assignThreadToPane(focusedPane.id, effectiveThreadId);
              }
              workspace.addPane(nextThread);
            }}
            onAddDesktop={() => {
              const nextThread = topLevelThreads.find(t => !t.archived && t.id !== effectiveThreadId)?.id ?? defaultThreadId;
              workspace.addDesktop(nextThread);
            }}
            {...(desktopRoute === "usage"
              ? {
                  usageLeft: (
                    <UsageBarLeft
                      source={source}
                      controller={usageController}
                      machineFilterSupported={usageCaps.machineFilter}
                      availableRuntimes={usageAvailableRuntimes}
                      accounts={usageBaseSnap?.accounts ?? []}
                    />
                  ),
                  usageActions: (
                    <UsageBarActions
                      controller={usageController}
                      stacked={usageStacked}
                      supportedRanges={usageCaps.ranges}
                    />
                  ),
                }
              : {})}
          />

          <div className={`bosun-desktop-workspace-row${panelExpanded ? " bosun-desktop-workspace-row--expanded" : ""}${desktopRoute === "threads" && panel?.open && activeSnapshot && !panelDrawer && !panelExpanded ? " bosun-desktop-workspace-row--split" : ""}`}>
            {/* Floating rounded-[24px] surface card (`apps/client/src/AppShell.tsx`) */}
            <div className="bosun-workspace-column">
            <main className={`bosun-workspace-card${showsDetails && detailsBeside ? " bosun-workspace-card--details" : ""}`} data-testid="desktop-workspace-card">
              <LocalMachineFaultNotice source={source} />
              {/* Quiet on-demand Multi-Desktop & Split-Pane strip (hidden in default 1-desktop 1-pane view) */}
              {desktopRoute === "threads" && showWorkspaceStrip && (
                <div className="bosun-workspace-strip" data-testid="workspace-desktop-strip">
                  <div className="bosun-workspace-strip__tabs" role="tablist" aria-label="工作桌面">
                    {workspace.layout.desktops.map(desk => {
                      const active = desk.id === activeDesktop.id;
                      return (
                        <div
                          key={desk.id}
                          className={`bosun-workspace-tab${active ? " bosun-workspace-tab--active" : ""}`}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={active}
                            data-testid={`desktop-tab:${desk.id}`}
                            className="bosun-workspace-tab__btn"
                            onClick={() => workspace.switchDesktop(desk.id)}
                          >
                            <span>{desk.name}</span>
                            {desk.panes.length > 1 && (
                              <span className="tabular" style={{ fontSize: 10.5, color: "var(--helper)" }}>
                                {desk.panes.length} 窗格
                              </span>
                            )}
                          </button>
                          {workspace.layout.desktops.length > 1 && (
                            <button
                              type="button"
                              aria-label={`关闭 ${desk.name}`}
                              data-testid={`desktop-close:${desk.id}`}
                              className="bosun-workspace-tab__close"
                              onClick={() => workspace.closeDesktop(desk.id)}
                            >
                              <X size={11} strokeWidth={2} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {workspace.canAddDesktop && (
                      <button
                        type="button"
                        className="bosun-workspace-strip__btn"
                        data-testid="desktop-add-btn"
                        onClick={() => workspace.addDesktop(defaultThreadId)}
                      >
                        <Plus size={12} />
                        <span>新桌面</span>
                      </button>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {workspace.canAddPane && (
                      <button
                        type="button"
                        className="bosun-workspace-strip__btn"
                        data-testid="pane-add-btn"
                        onClick={() => {
                          const used = new Set(activeDesktop.panes.map(p => p.threadId).filter(Boolean));
                          const nextThread = topLevelThreads.find(t => !t.archived && !used.has(t.id))?.id ?? defaultThreadId;
                          workspace.addPane(nextThread);
                        }}
                      >
                        <Columns2 size={12} />
                        <span>分屏 ({activeDesktop.panes.length}/3)</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {subtaskNotice && (
                <div className="bosun-subtask-notice" role="status" data-testid="subtask-unavailable-notice">
                  <span style={{ flex: 1, minWidth: 0 }}>{subtaskNotice.message}</span>
                  <button
                    type="button"
                    className="bosun-chrome-icon-btn"
                    style={{ width: 22, height: 22 }}
                    aria-label="关闭提示"
                    onClick={() => setSubtaskNotice(null)}
                  >
                    <X size={13} strokeWidth={1.8} />
                  </button>
                </div>
              )}

              {desktopRoute === "threads" && emptyProject && renderProjectStart(emptyProject)}

              {desktopRoute === "threads" && !effectiveThreadId && !emptyProject && defaultThread.waiting && <OpeningThreads />}

              {showsNewThread && (
                <NewThreadScreen
                  key={newDraftKey}
                  source={source}
                  onPlace={setNewThreadPlace}
                  {...(newThreadProject ? { startIn: newThreadProject } : {})}
                  {...(startOnMachineId ? { startOn: startOnMachineId } : {})}
                  desktop
                  {...draftProps(newDraftKey)}
                  otherDrafts={otherNewDrafts}
                  focusRequest={newThreadFocusSeq}
                  onBack={() => setCreatingThread(false)}
                  onCreated={openStarted}
                  onCreatedUnsent={unsent => openUnsent(unsent)}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenConnectMachine={openConnectMachine}
                />
              )}

              {desktopRoute === "threads" && effectiveThreadId && !isMultiPane && (() => {
                const chat = (tabs?: React.ReactNode) => (
                <ThreadScreen
                  tabs={tabs}
                  key={`${focusedPane.id}:${effectiveThreadId}`}
                  source={source}
                  threadId={effectiveThreadId}
                  focusSeq={startedThreadId === effectiveThreadId ? 1 : 0}
                  focusItemId={focusedPane.focusItemId ?? focusItemId}
                  showBackButton={false}
                  desktop
                  detailsShown={showsDetails}
                  findOpen={findOpen}
                  activeRightArtifactId={activeRightArtifactId}
                  activeRightChildId={activeRightChildId}
                  {...paneDraftProps(focusedPane.id, effectiveThreadId)}
                  onCloseFind={() => setFindOpen(false)}
                  onBack={() => setActiveThreadId(null)}
                  onOpenThread={openThreadAt}
                  onOpenSubtask={openSubtaskSplit}
                  onOpenArtifact={openArtifactPreview}
                  onNewThread={openNewThread}
                  onToggleTerminal={toggleTerminal}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenUsage={openUsageLimits}
                  onOpenProjectTool={openProjectTool}
                  onMoveThread={openMove}
                />
                );
                return openHome ? renderProject(openHome, chat, false, beside) : chat();
              })()}

              {desktopRoute === "threads" && !emptyProject && isMultiPane && (
                <div
                  className="bosun-pane-grid"
                  data-testid="multi-pane-grid"
                  style={{ gridTemplateColumns: `repeat(${activeDesktop.panes.length}, minmax(0, 1fr))` }}
                >
                  {activeDesktop.panes.map(pane => {
                    const paneThreadId = pane.threadId ?? defaultThreadId;
                    const paneFocused = pane.id === focusedPane.id;
                    return (
                      <div
                        key={pane.id}
                        data-testid={`pane:${pane.id}`}
                        data-pane-focused={String(paneFocused)}
                        className={`bosun-pane-cell${paneFocused ? " bosun-pane-cell--focused" : ""}`}
                        onMouseDown={() => workspace.setFocusedPane(pane.id)}
                      >
                        {paneThreadId ? (
                          renderPane(paneThreadId, tabs => (
                          <ThreadScreen
                            tabs={tabs}
                            key={`${pane.id}:${paneThreadId}`}
                            source={source}
                            threadId={paneThreadId}
                            focusSeq={startedThreadId === paneThreadId ? 1 : 0}
                            focusItemId={pane.focusItemId ?? null}
                            showBackButton={false}
                            desktop
                            detailsShown={showsDetails && paneFocused}
                            findOpen={findOpen && paneFocused}
                            activeRightArtifactId={paneFocused ? activeRightArtifactId : null}
                            activeRightChildId={paneFocused ? activeRightChildId : null}
                            {...paneDraftProps(pane.id, paneThreadId)}
                            paneId={pane.id}
                            paneFocused={paneFocused}
                            canClosePane
                            availableThreads={topLevelThreads.filter(t => !t.archived)}
                            onFocusPane={() => workspace.setFocusedPane(pane.id)}
                            onClosePane={() => workspace.removePane(pane.id)}
                            onSwitchPaneThread={tid => workspace.assignThreadToPane(pane.id, tid)}
                            onCloseFind={() => setFindOpen(false)}
                            onBack={() => workspace.removePane(pane.id)}
                            onOpenThread={id => workspace.assignThreadToPane(pane.id, id)}
                            onOpenSubtask={openSubtaskSplit}
                            onOpenArtifact={openArtifactPreview}
                            onNewThread={openNewThread}
                            onToggleTerminal={toggleTerminal}
                            onOpenMachineSettings={openMachineSettings}
                            onOpenUsage={openUsageLimits}
                            onOpenProjectTool={openProjectTool}
                            onMoveThread={openMove}
                          />
                          ))
                        ) : (
                          <NewThreadScreen
                            key={newDraftKey}
                            source={source}
                            {...(newThreadProject ? { startIn: newThreadProject } : {})}
                  {...(startOnMachineId ? { startOn: startOnMachineId } : {})}
                            desktop
                            {...draftProps(newDraftKey)}
                            otherDrafts={otherNewDrafts}
                            focusRequest={newThreadFocusSeq}
                            onBack={() => workspace.removePane(pane.id)}
                            onCreated={id => {
                              workspace.assignThreadToPane(pane.id, id);
                              setStartedThreadId(id);
                            }}
                            onCreatedUnsent={unsent => openUnsent(unsent, pane.id)}
                            onOpenMachineSettings={openMachineSettings}
                            onOpenConnectMachine={openConnectMachine}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {desktopRoute === "tasks" && (
                <TasksTab
                  source={source}
                  desktop
                  requestedTool={taskCenterRequest}
                  requestedPlace={mapPlace}
                  onOpenProjectTool={openProjectTool}
                  onCreatedUnsent={openUnsent}
                  onOpenThread={openThreadAt}
                  onOpenSubtask={openSubtaskSplit}
                  onOpenMachineSettings={() => openMachineSettings()}
                  onOpenConnectMachine={openConnectMachine}
                />
              )}

              {desktopRoute === "usage" && (
                <UsageTab
                  source={source}
                  desktop
                  controller={usageController}
                  availableWidth={mainW}
                  sidebarOpen={sidebarOpen}
                  dataVersion={tick}
                  onOpenUsageSettings={() => setDesktopSettings({ section: "usage-sources" })}
                />
              )}

              {showsDetails && activeSnapshot && (
                <DetailsPanel
                  source={source}
                  beside={detailsBeside}
                  snapshot={activeSnapshot}
                  machine={activeMachine}
                  subtasks={activeThreadSubtasks}
                  onClose={() => setDetailsOpen(false)}
                  onOpenThread={openThreadAt}
                  onOpenArtifact={artifact => openArtifactPreview(activeSnapshot.summary.id, artifact.id)}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenSubtask={openSubtaskSplit}
                  onOpenMap={place => {
                    navigateDesktop("tasks");
                    setMapPlace(place);
                  }}
                />
              )}

            </main>

            {terminalOpen && activeSnapshot && (
              <TerminalDock key={activeSnapshot.summary.id} terminals={terminals} snapshot={activeSnapshot} onClose={() => setTerminalThread(null)} />
            )}
            </div>

            {/* The panel beside the thread: changes, subtasks, artifacts and the subtasks' own threads */}
            {desktopRoute === "threads" && panel?.open && activeSnapshot && (
              <RightPanel
                key={activeSnapshot.summary.id}
                source={source}
                snapshot={activeSnapshot}
                subtasks={activeThreadSubtasks}
                {...(terminals ? { terminals } : {})}
                layout={panel}
                onChange={change => {
                  changePanel(activeSnapshot.summary.id, change);
                  const next = activeTab(change(panel));
                  if (next?.kind === "terminal") setTerminalThread(null);
                  if (next?.kind === "artifact" && !artifactLoadByKey[`${next.threadId}:${next.artifactId}`]) {
                    triggerArtifactPreviewLoad(next.threadId, next.artifactId);
                  }
                }}
                drawer={panelDrawer}
                theme={resolvedTheme}
                revealKey={rightChildFocusSeq}
                onOpenSubtask={openSubtaskSplit}
                onOpenArtifact={openArtifactPreview}
                resolveArtifact={({ threadId, artifactId }) => {
                  const allowed = threadId === activeSnapshot.summary.id || panel.tabs.some(t => t.kind === "child" && t.threadId === threadId);
                  const owner = threadId === activeSnapshot.summary.id ? activeSnapshot : allowed ? source.thread(threadId) : undefined;
                  return owner?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === artifactId);
                }}
                onOpenPublishSettings={() => setDesktopSettings({ section: "publish" })}
                artifactLoadState={(tid, aid) => artifactLoadByKey[`${tid}:${aid}`] ?? { loading: false, error: null }}
                {...(source.loadArtifactPreview
                  ? { onRetryArtifactLoad: (tid, aid) => triggerArtifactPreviewLoad(tid, aid) }
                  : {})}
                renderChildPane={child => (
                  <ThreadScreen
                    key={`right-split:${child.threadId}`}
                    source={source}
                    threadId={child.threadId}
                    showBackButton={false}
                    desktop
                    secondary
                    focusSeq={rightChildFocusSeq}
                    activeRightArtifactId={activeRightArtifactId}
                    activeRightChildId={activeRightChildId}
                    {...paneDraftProps("right-split", child.threadId)}
                    onBack={() => changePanel(activeSnapshot.summary.id, cur => closeTab(cur, `child:${child.threadId}`))}
                    onOpenThread={id => openThread(id)}
                    onOpenSubtask={openSubtaskSplit}
                    onOpenArtifact={openArtifactPreview}
                    onOpenMachineSettings={openMachineSettings}
                    onOpenUsage={openUsageLimits}
                    onOpenProjectTool={openProjectTool}
                  />
                )}
                onPromote={id => openThread(id)}
                {...(source.openArtifactExternal
                  ? {
                      onOpenArtifactExternal: (targetThreadId: ThreadId, artifactId: string) =>
                        source.openArtifactExternal!(targetThreadId, artifactId),
                    }
                  : {})}
              />
            )}
          </div>

          {/* Bottom 32px StatusBar under the main right column ONLY */}
          <DesktopStatusBar
            source={source}
            mainWidth={mainW}
            onJumpToAttention={item => openThread(item.threadId, item.itemId)}
            onOpenUsage={openUsageLimits}
            onOpenTasks={() => navigateDesktop("tasks")}
            onOpenMachineSettings={openMachineSettings}
            onOpenConnectMachine={openConnectMachine}
            onOpenThread={(id, itemId) => openThread(id, itemId)}
            activeThreadId={desktopRoute === "threads" ? chosenThreadId : null}
          />
        </div>

        <CommandPalette
          open={paletteOpen}
          source={source}
          theme={theme}
          sidebarOpen={sidebarOpen}
          threadOpen={desktopRoute === "threads" && Boolean(activeThreadSummary)}
          splitOpen={splitOpen}
          terminalOpen={terminalOpen}
          terminalHistoryOnly={Boolean(activeThreadSummary && withoutProject(activeThreadSummary))}
          canArchiveCurrent={Boolean(
            desktopRoute === "threads" &&
              activeThreadSummary &&
              !activeThreadSummary.archived &&
              source.setThreadArchived &&
              (source.mode === "demo" || source.connection() === "connected"),
          )}
          onClose={() => setPaletteOpen(false)}
          onSelectThread={(id, itemId) => openThread(id, itemId)}
          onSelectArtifact={openArtifactPreview}
          onNewThread={openNewThread}
          onNextAttention={openNextWaiting}
          onOpenMachines={() => {
            setPaletteOpen(false);
            setDesktopSettings({ section: "machines" });
          }}
          {...(activeThreadSummary && source.setThreadArchived
            ? {
                onArchiveCurrent: () => void source.setThreadArchived!(activeThreadSummary.id, true),
              }
            : {})}
          onToggleSidebar={() => setSidebarOpen(v => !v)}
          onToggleTerminal={toggleTerminal}
          onToggleSplit={() => effectiveThreadId && changePanel(effectiveThreadId, togglePanel)}
          onSetTheme={setTheme}
          onNavigate={navigateDesktop}
        />
        {newProjectDialog}
        {incomingTaskDialog}
        {moveDialogs}
        {connectMachineDialog}
        {notificationBannersOverlay}
        {accountDialog}
      </div>
    );
  }

  // ---- MOBILE SHELL (`< 900px`): responsive 4-tab layout with slim floating rounded dock ----
  const navItems: readonly { id: MainTab; label: string; icon: React.ReactNode; count?: number }[] = [
    { id: "threads", label: "对话", icon: <MessageSquare size={19} strokeWidth={1.8} />, ...(attentionCount > 0 ? { count: attentionCount } : {}) },
    { id: "tasks", label: "任务", icon: <ListTodo size={19} strokeWidth={1.8} />, ...(waitingTasksCount > 0 ? { count: waitingTasksCount } : {}) },
    { id: "usage", label: "用量", icon: <BarChart3 size={19} strokeWidth={1.8} /> },
    { id: "settings", label: "设置", icon: <Settings size={19} strokeWidth={1.8} /> },
  ];

  const mobileEmptyProject = emptyProjectKey ? homes.byKey.get(emptyProjectKey) : undefined;
  const mobileInDetail =
    (tab === "threads" && (activeThreadId !== null || mobileEmptyProject !== undefined || creatingThread || mobileArtifact !== null)) ||
    (tab === "settings" && settingsSubpage.kind !== "root");
  const showMobileDock = !mobileInDetail && !paletteOpen && !mobileKeyboardOpen;
  const mobileArtifactItem = mobileArtifact
    ? source
        .thread(mobileArtifact.threadId)
        ?.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === mobileArtifact.artifactId)
    : undefined;

  return withThreadActions(
    <div className={`app-shell${showMobileDock ? " app-shell--has-dock" : ""}`} data-testid="bosun-app-shell">
      <LocalMachineFaultNotice source={source} atTop />
      <main className="shell-main">
        {tab === "threads" && (
          <>
            {!activeThreadId && !creatingThread && !mobileEmptyProject && (
              <div className="shell-list-pane">
                <ThreadsTab
                  source={source}
                  homes={homes}
                  view={threadListView}
                  onViewChange={setThreadListView}
                  activeThreadId={activeThreadId}
                  onSelectThread={openThread}
                  onOpenProject={key => openProject(key)}
                  onNewProject={() => setNewProjectOpen(true)}
                  onNewThread={openNewThread}
                  onOpenSearch={() => setPaletteOpen(true)}
                />
              </div>
            )}

            {!creatingThread && mobileEmptyProject && (
              <div className="shell-detail-pane">{renderProjectStart(mobileEmptyProject)}</div>
            )}

            {creatingThread && (
              <div className="shell-detail-pane">
                <NewThreadScreen
                  key={newDraftKey}
                  source={source}
                  {...(newThreadProject ? { startIn: newThreadProject } : {})}
                  {...(startOnMachineId ? { startOn: startOnMachineId } : {})}
                  {...draftProps(newDraftKey)}
                  otherDrafts={otherNewDrafts}
                  focusRequest={newThreadFocusSeq}
                  onBack={() => setCreatingThread(false)}
                  onCreated={id => openThread(id)}
                  onCreatedUnsent={unsent => openUnsent(unsent)}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenConnectMachine={openConnectMachine}
                />
              </div>
            )}

            {!creatingThread && mobileArtifact && (
              <div className="shell-detail-pane" data-testid="mobile-artifact-screen">
                <ArtifactPreviewPane
                  item={mobileArtifactItem}
                  theme={resolvedTheme}
                  mobile
                  loading={artifactLoadByKey[`${mobileArtifact.threadId}:${mobileArtifact.artifactId}`]?.loading ?? false}
                  loadError={artifactLoadByKey[`${mobileArtifact.threadId}:${mobileArtifact.artifactId}`]?.error ?? null}
                  source={source}
                  threadId={mobileArtifact.threadId}
                  {...(source.loadArtifactPreview
                    ? {
                        onRetryLoad: () =>
                          triggerArtifactPreviewLoad(mobileArtifact.threadId, mobileArtifact.artifactId),
                      }
                    : {})}
                  onClose={() => setMobileArtifact(null)}
                  {...(source.openArtifactExternal && mobileArtifactItem?.state === "active"
                    ? {
                        onOpenExternal: (artifactId: string) =>
                          source.openArtifactExternal!(mobileArtifact.threadId, artifactId),
                      }
                    : {})}
                />
              </div>
            )}

            {!creatingThread && !mobileArtifact && activeThreadId && (
              <div className="shell-detail-pane">
                {subtaskNotice && (
                  <div className="bosun-subtask-notice" role="status" data-testid="subtask-unavailable-notice">
                    <span style={{ flex: 1, minWidth: 0 }}>{subtaskNotice.message}</span>
                    <button
                      type="button"
                      className="bosun-chrome-icon-btn"
                      style={{ width: 24, height: 24 }}
                      aria-label="关闭提示"
                      onClick={() => setSubtaskNotice(null)}
                    >
                      <X size={13} strokeWidth={1.8} />
                    </button>
                  </div>
                )}
                {(workspace.layout.desktops.length > 1 || workspace.activeDesktop.panes.length > 1) && (
                  <div className="bosun-mobile-workspace-switcher" data-testid="mobile-workspace-switcher">
                    {workspace.layout.desktops.map(desk => (
                      <button
                        key={desk.id}
                        type="button"
                        data-testid={`mobile-desktop-tab:${desk.id}`}
                        className={`bosun-pill-btn${desk.id === workspace.activeDesktop.id ? " bosun-pill-btn--active" : ""}`}
                        onClick={() => {
                          workspace.switchDesktop(desk.id);
                          const targetPane = desk.panes.find(p => p.id === desk.focusedPaneId) ?? desk.panes[0];
                          if (targetPane?.threadId) setActiveThreadId(targetPane.threadId);
                        }}
                      >
                        {desk.name}
                      </button>
                    ))}
                    {workspace.activeDesktop.panes.length > 1 &&
                      workspace.activeDesktop.panes.map((pane, idx) => (
                        <button
                          key={pane.id}
                          type="button"
                          data-testid={`mobile-pane-tab:${pane.id}`}
                          className={`bosun-pill-btn${pane.id === workspace.focusedPane.id ? " bosun-pill-btn--active" : ""}`}
                          onClick={() => {
                            workspace.setFocusedPane(pane.id);
                            if (pane.threadId) setActiveThreadId(pane.threadId);
                          }}
                        >
                          窗格 {idx + 1}
                        </button>
                      ))}
                  </div>
                )}
                {(() => {
                const mobileHome = homes.ofChat(activeThreadId);
                const mobileLinkAction = linkAction(source.thread(activeThreadId)?.summary);
                const chat = (tabs?: React.ReactNode) => (
                <ThreadScreen
                  tabs={tabs}
                  key={`${workspace.focusedPane.id}:${activeThreadId}`}
                  source={source}
                  threadId={activeThreadId}
                  focusItemId={focusItemId}
                  showBackButton
                  {...(mobileReturnParentId && mobileReturnParentId !== activeThreadId
                    ? {
                        parentBreadcrumb: {
                          title: source.thread(mobileReturnParentId)?.summary.title ?? "父会话",
                          onBackToParent: () => {
                            const parentId = mobileReturnParentId;
                            setMobileReturnParentId(null);
                            setActiveThreadId(parentId);
                            setFocusItemId(null);
                            setSubtaskNotice(null);
                          },
                        },
                      }
                    : {})}
                  {...paneDraftProps(workspace.focusedPane.id, activeThreadId)}
                  onBack={() => {
                    if (mobileReturnParentId && mobileReturnParentId !== activeThreadId) {
                      const parentId = mobileReturnParentId;
                      setMobileReturnParentId(null);
                      setActiveThreadId(parentId);
                      setFocusItemId(null);
                      return;
                    }
                    setActiveThreadId(null);
                    setFocusItemId(null);
                  }}
                  onOpenThread={openThreadAt}
                  onOpenSubtask={openSubtaskSplit}
                  onOpenArtifact={openArtifactPreview}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenUsage={openUsageLimits}
                  onOpenProjectTool={openProjectTool}
                  {...(mobileLinkAction ? { onLinkThread: mobileLinkAction } : {})}
                  onMoveThread={openMove}
                />
                );
                return mobileHome ? renderProject(mobileHome, chat) : chat();
                })()}
              </div>
            )}
          </>
        )}

        {tab === "tasks" && (
          <div className="shell-detail-pane">
            {subtaskNotice && (
              <div className="bosun-subtask-notice" role="status" data-testid="subtask-unavailable-notice">
                <span style={{ flex: 1, minWidth: 0 }}>{subtaskNotice.message}</span>
                <button
                  type="button"
                  className="bosun-chrome-icon-btn"
                  style={{ width: 24, height: 24 }}
                  aria-label="关闭提示"
                  onClick={() => setSubtaskNotice(null)}
                >
                  <X size={13} strokeWidth={1.8} />
                </button>
              </div>
            )}
            <TasksTab
              source={source}
              requestedTool={taskCenterRequest}
              onOpenProjectTool={openProjectTool}
              onOpenThread={openThreadAt}
              onOpenSubtask={openSubtaskSplit}
              onOpenMachineSettings={() => openMachineSettings()}
              onOpenConnectMachine={openConnectMachine}
            />
          </div>
        )}

        {tab === "usage" && (
          <div className="shell-detail-pane">
            <UsageTab source={source} dataVersion={tick} />
          </div>
        )}

        {tab === "settings" && (
          <div className="shell-detail-pane">
            <SettingsTab
              source={source}
              accountKey={activeIdentityKey}
              subpage={settingsSubpage}
              activeThreadId={activeThreadId}
              onNavigate={setSettingsSubpage}
              onSwitchToSignIn={() => handleSignOut()}
              onOpenConnectMachine={openConnectMachine}
              onOpenUsage={() => setTab("usage")}
              {...(pushEnvOverride ? { pushEnvOverride } : {})}
            />
          </div>
        )}
      </main>

      {showMobileDock && (
        <MobileDockNav<MainTab>
          items={navItems}
          activeId={tab}
          onSelect={nextTab => {
            setTab(nextTab);
            setMobileArtifact(null);
            if (nextTab === "threads") {
              setCreatingThread(false);
              setActiveThreadId(null);
            } else if (nextTab === "settings") {
              setSettingsSubpage({ kind: "root" });
    setTaskCenterRequest(null);
            }
          }}
        />
      )}
      <CommandPalette
        open={paletteOpen}
        source={source}
        theme={theme}
        sidebarOpen={false}
        threadOpen={tab === "threads" && Boolean(activeThreadId) && !creatingThread}
        splitOpen={false}
        terminalOpen={false}
        canArchiveCurrent={Boolean(
          tab === "threads" &&
            activeThreadId &&
            !creatingThread &&
            source.setThreadArchived &&
            !source.thread(activeThreadId)?.summary.archived &&
            (source.mode === "demo" || source.connection() === "connected"),
        )}
        isMobile
        onClose={() => setPaletteOpen(false)}
        onSelectThread={(id, itemId) => openThread(id, itemId)}
        onSelectArtifact={openArtifactPreview}
        onNewThread={openNewThread}
        onNextAttention={openNextWaiting}
        onOpenMachines={() => {
          setPaletteOpen(false);
          openMachineSettings();
        }}
        {...(activeThreadId && source.setThreadArchived
          ? {
              onArchiveCurrent: () => void source.setThreadArchived!(activeThreadId, true),
            }
          : {})}
        onSetTheme={setTheme}
        onNavigate={route => {
          setPaletteOpen(false);
          if (route === "new") {
            openNewThread();
            return;
          }
          setCreatingThread(false);
          if (route === "settings") {
            setSettingsSubpage({ kind: "root" });
    setTaskCenterRequest(null);
          } else {
            setActiveThreadId(null);
          }
          setTab(route);
        }}
      />
      {newProjectDialog}
      {incomingTaskDialog}
      {moveDialogs}
      {connectMachineDialog}
      {notificationBannersOverlay}
      {accountDialog}
    </div>
  );
}

/** Room for a readable chat and the list beside it. */
const PROJECT_BESIDE_MIN_WIDTH = 960;

const NO_DRAFT: PaneDraftState = { text: "", attachments: [], quotes: [] };
const NEW_THREAD_DRAFT = "new";
const newDraftKeyOf = (projectKey: string | undefined): string => (projectKey ? `${NEW_THREAD_DRAFT}:${projectKey}` : NEW_THREAD_DRAFT);
const isNewDraft = (key: string): boolean => /^new(?=$|[:#])/.test(key);
/** A second draft from the same place has `#` and a random part at its end. */
const SPLIT = /#[0-9a-f-]{36}$/;
const projectOfDraft = (key: string): string | undefined => key.replace(SPLIT, "").slice(NEW_THREAD_DRAFT.length + 1) || undefined;

/** Puts a draft where it was, before what is there now. What was written for something else since stays on its own. */
const putDraftBack = (drafts: Readonly<Record<string, PaneDraftState>>, key: string, draft: PaneDraftState): Record<string, PaneDraftState> => {
  const now = drafts[key];
  if (!now || isEmptyDraft(now)) return { ...drafts, [key]: draft };
  if (!isNewDraft(key) || !draft.target || !now.target || sameTarget(draft.target, now.target)) return { ...drafts, [key]: joinDrafts(draft, now) };
  return { ...drafts, [`${key.replace(SPLIT, "")}#${crypto.randomUUID()}`]: draft };
};

const keptDraft = ({ text, attachments, quotes, target }: PaneDraftState, threadId?: ThreadId): Draft => ({
  ...(threadId ? { threadId } : {}),
  text,
  quotes,
  files: attachments.map(a => a.name),
  target,
});
const restoredDraft = (entry: StoredDraft): PaneDraftState => ({
  text: entry.text,
  attachments: (entry.files ?? []).map(lostAttachment),
  quotes: entry.quotes ?? [],
  target: entry.target,
});

const hasChat = (home: ProjectHome): home is ProjectHome & { chat: ThreadSummary } => home.chat !== undefined;

/** Leaves the page it is drawn on as soon as it shows. */
function OnMount({ run }: { run: () => void }) {
  const done = useRef(false);
  useLayoutEffect(() => {
    if (!done.current) run();
    done.current = true;
  }, []);
  return null;
}

export function App(props: BosunAppProps) {
  return (
    <PreferencesProvider>
      <BosunShell {...props} />
    </PreferencesProvider>
  );
}
