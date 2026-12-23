import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, ListTodo, MessageSquare, Settings } from "lucide-react";
import {
  clearPersistedSessionPointer,
  clearPersistedWebSession,
  DesktopBridgeDataSource,
  getDesktopBridgeConfig,
  IndexedDbLocalStore,
  recordTrackedSelfDevice,
  restoreValidatedWebSession,
  validateDesktopBridgeConfig,
  validateRelayUrl,
  WebAccountClient,
  WebDeviceKeys,
  WebRecoverySyncStore,
  type BosunDataSource,
  type DeviceKeyStore,
  type MachineId,
  type RecoverySyncKeyStore,
  type RuntimeLabel,
  type ThreadId,
  type UsageRange,
  type UsageViewTab,
  type WebLocalStore,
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
import {
  DesktopSettingsPage,
  type DesktopSettingsSection,
} from "./components/DesktopSettingsPage.tsx";
import { DeviceApprovalModal } from "./components/DeviceApprovalModal.tsx";
import { BosunMark } from "./components/Primitives.tsx";
import { NewThreadScreen } from "./screens/NewThreadScreen.tsx";
import { SettingsTab, type SettingsSubpage } from "./screens/SettingsTab.tsx";
import {
  isLoopbackBrowserOrigin,
  SignInScreen,
  type WebAuthServices,
} from "./screens/SignInScreen.tsx";
import { TasksTab } from "./screens/TasksTab.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { ThreadsTab } from "./screens/ThreadsTab.tsx";
import {
  usageAvailableWidth,
  UsageBarActions,
  UsageBarLeft,
  UsageTab,
  usageToolbarLayout,
  type UsageController,
} from "./screens/UsageTab.tsx";
import { PreferencesProvider, usePreferences } from "./state/preferences.tsx";

type MainTab = "threads" | "tasks" | "usage" | "settings";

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
  const { theme, setTheme } = usePreferences();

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

  const [auth, setAuth] = useState<AuthGateState>(() => {
    if (initialSource) {
      if (initialSignedIn === false) {
        return { status: "unauthenticated", notice: null, canRetryRestore: false };
      }
      return { status: "authenticated", source: initialSource, nativeLocal: initialNativeLocal };
    }
    // Standalone browser Web & packaged desktop bridge BOTH start in `checking` so there is ZERO workspace flash.
    return { status: "checking" };
  });

  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<MainTab>(initialDeepLink.tab);
  const [activeThreadId, setActiveThreadId] = useState<ThreadId | null>(initialDeepLink.threadId);
  const [focusItemId, setFocusItemId] = useState<string | null>(initialDeepLink.itemId);
  const [creatingThread, setCreatingThread] = useState(false);
  const [settingsSubpage, setSettingsSubpage] = useState<SettingsSubpage>({ kind: "root" });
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
  const [usageRefreshing, setUsageRefreshing] = useState(false);

  // Desktop-specific workspace chrome states (`apps/client/src/AppShell.tsx`)
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [history, setHistory] = useState<ThreadId[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  // Boot validation: packaged Mac desktop bridge OR strictly validated standalone Web session restore.
  useEffect(() => {
    if (initialSource) return;
    let cancelled = false;
    setAuth({ status: "checking" });

    const runBootAuth = async () => {
      // 1. Packaged Mac native desktop bridge ONLY when present AND validated live against loopback `/api/desktop/state`.
      const bridgeCfg = getDesktopBridgeConfig();
      if (bridgeCfg) {
        try {
          const snapshot = await validateDesktopBridgeConfig(bridgeCfg, {
            ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          });
          if (cancelled) return;
          const ds = new DesktopBridgeDataSource(bridgeCfg, snapshot, {
            ...(authServices?.fetchImpl ? { fetchImpl: authServices.fetchImpl } : {}),
          });
          ds.startEvents();
          desktopBridgeRef.current = ds;
          const authKind = ds.authStateKind();
          if (authKind === "signed_out") {
            nativeBridgeSourceRef.current = null;
            setAuth({ status: "unauthenticated", notice: null, canRetryRestore: false });
            return;
          }
          const isLocalOnly = authKind === "local_only";
          nativeBridgeSourceRef.current = isLocalOnly ? ds : null;
          setAuth({ status: "authenticated", source: ds, nativeLocal: isLocalOnly });
          return;
        } catch {
          if (cancelled) return;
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
      if (cancelled) {
        if (restored.ok) restored.session.close();
        return;
      }
      if (restored.ok) {
        setAuth({
          status: "authenticated",
          source: restored.session,
          nativeLocal: false,
          dataStore: restored.dataStore,
        });
      } else {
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
  const isNativeLocal = auth.status === "authenticated" && auth.nativeLocal && !auth.source.accountId;

  const resetTransientUi = useCallback(() => {
    setDesktopSettings(null);
    setPaletteOpen(false);
    setDetailsOpen(false);
    setTerminalOpen(false);
    setSplitOpen(false);
    setFindOpen(false);
    setCreatingThread(false);
    setSettingsSubpage({ kind: "root" });
  }, []);

  // Explicit Sign-Out: closes live session immediately, clears persisted session + device keys +
  // signed-out account store, and NEVER silently retains an active workspace on cleanup failure.
  const handleSignOut = useCallback(async () => {
    const current = auth.status === "authenticated" ? auth : null;
    resetTransientUi();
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
        let signOutError: string | null = null;
        try {
          await desktopSource.signOutDesktop();
        } catch (err) {
          signOutError =
            err instanceof Error && err.message
              ? `退出登录清理未完成：${err.message}`
              : "退出登录清理未完成，请重试。";
        }
        setAuth({
          status: "unauthenticated",
          notice: signOutError ?? "已退出登录。",
          canRetryRestore: false,
        });
        return;
      }

      const relayUrl = current.source.relayUrl;
      const signingOutAccountId = current.source.accountId;
      const signingOutDeviceId = current.source.deviceId;
      const allowLoopback = authServices?.allowInsecureLoopback ?? isLoopbackBrowserOrigin();
      current.source.close?.();
      nativeBridgeSourceRef.current = null;
      // Transition out of the workspace immediately so an active session is never retained.
      setAuth({ status: "unauthenticated", notice: "正在退出登录…", canRetryRestore: false });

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
  }, [auth, initialSource, resetTransientUi, getAuthStore, getKeyStore, getRecoverySync, authServices]);

  // Subscribe to active source data updates AND runtime auth rejections (`4401`/`4403`/`revoked`/`disabled`).
  useEffect(() => {
    if (!activeSource) return;
    return activeSource.subscribe(event => {
      if (event.type === "auth_error") {
        activeSource.close?.();
        resetTransientUi();
        setActiveThreadId(null);
        setFocusItemId(null);
        setTab("threads");
        if (!initialSource) {
          // Clear ONLY the rejected session pointer; preserve local history/outbox on unexpected error.
          void clearPersistedSessionPointer(getAuthStore());
        }
        setAuth({
          status: "unauthenticated",
          notice: event.message || "登录授权已失效，请重新登录。",
          canRetryRestore: false,
        });
        return;
      }
      setTick(t => t + 1);
    });
  }, [activeSource, initialSource, resetTransientUi, getAuthStore]);

  // Listen to Service Worker push notification deep-link messages (`/thread/:id?item=:item`)
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type === "bosun:navigate" && typeof data.url === "string") {
        const parsedUrl = new URL(data.url, window.location.origin);
        const route = parseInitialDeepLink(parsedUrl.pathname, parsedUrl.search, parsedUrl.hash);
        // Updates pending route state only; auth gate still blocks workspace rendering until authenticated.
        setTab(route.tab);
        setCreatingThread(false);
        setActiveThreadId(route.threadId);
        setFocusItemId(route.itemId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  // Desktop global shortcuts (`apps/client/src/data/shortcuts.ts`):
  // ⌘K search, ⌘N new thread, ⌘, settings, ⌘F find in thread, ⌘⇧A next attention,
  // ⌘B sidebar toggle, ⌘\ split pane toggle, ⌘J terminal toggle, ⌘W close split pane.
  useEffect(() => {
    if (!isDesktop || !activeSource) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "k" && !desktopSettings) {
        e.preventDefault();
        setPaletteOpen(v => !v);
      } else if (key === "n" && !desktopSettings) {
        e.preventDefault();
        setPaletteOpen(false);
        setTab("threads");
        setCreatingThread(true);
      } else if (key === ",") {
        e.preventDefault();
        setPaletteOpen(false);
        setDesktopSettings(prev => (prev ? null : { section: "chat" }));
      } else if (key === "b" && !desktopSettings) {
        e.preventDefault();
        setSidebarOpen(v => !v);
      } else if (key === "\\" && !desktopSettings && tab === "threads" && !creatingThread) {
        e.preventDefault();
        setSplitOpen(v => !v);
      } else if (key === "j" && !desktopSettings && tab === "threads" && !creatingThread) {
        e.preventDefault();
        setTerminalOpen(v => !v);
      } else if (key === "w" && splitOpen && !desktopSettings && tab === "threads" && !creatingThread) {
        e.preventDefault();
        setSplitOpen(false);
      } else if (key === "f" && !desktopSettings && tab === "threads" && !creatingThread) {
        e.preventDefault();
        setFindOpen(true);
      } else if (key === "a" && e.shiftKey && !desktopSettings) {
        const next = activeSource.attentionItems()[0];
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
  }, [isDesktop, activeSource, tab, creatingThread, desktopSettings, splitOpen]);

  const attentionCount = useMemo(() => {
    void tick;
    return activeSource ? activeSource.attentionItems().length : 0;
  }, [activeSource, tick]);

  const activeTasksCount = useMemo(() => {
    void tick;
    return activeSource
      ? activeSource
          .subtasks()
          .filter(s => s.state === "running" || s.state === "waiting_approval" || s.state === "waiting_input").length
      : 0;
  }, [activeSource, tick]);

  // ---- AUTH GATE 1: Session / Bridge Checking (ZERO workspace flash) ----
  if (auth.status === "checking") {
    return (
      <div
        data-testid="auth-checking"
        style={{
          minHeight: "100%",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          background: "var(--bg)",
          color: "var(--description)",
          fontSize: 13.5,
        }}
      >
        <BosunMark size={34} />
        <span>正在验证会话…</span>
      </div>
    );
  }

  // ---- AUTH GATE 2: Mandatory Real Sign-In (NO demo/anonymous bypass on standalone Web) ----
  if (auth.status === "unauthenticated") {
    const validatedNativeBridge = nativeBridgeSourceRef.current;
    const activeDesktopBridge = desktopBridgeRef.current;
    return (
      <SignInScreen
        notice={auth.notice}
        canRetryRestore={auth.canRetryRestore}
        {...(auth.canRetryRestore && !initialSource
          ? {
              onRetryRestore: () => setRestoreAttempt(v => v + 1),
            }
          : {})}
        {...(authServices ? { authServices } : {})}
        {...(activeDesktopBridge
          ? {
              desktopBridge: activeDesktopBridge,
              onDesktopAuthenticated: bridge => {
                desktopBridgeRef.current = bridge;
                nativeBridgeSourceRef.current = null;
                setAuth({
                  status: "authenticated",
                  source: bridge,
                  nativeLocal: false,
                });
              },
            }
          : {})}
        onAuthenticated={(session, meta) => {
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
    if (isDesktop) {
      setPaletteOpen(false);
      setDesktopSettings({ section: "machines", machineId });
      return;
    }
    setTab("settings");
    setCreatingThread(false);
    setSettingsSubpage({ kind: "machine", machineId });
  };

  const navigateDesktop = (route: DesktopRoute) => {
    if (route === "settings") {
      setPaletteOpen(false);
      setDesktopSettings({ section: "chat" });
      return;
    }
    setDesktopSettings(null);
    if (route === "new") {
      setTab("threads");
      setCreatingThread(true);
      return;
    }
    setCreatingThread(false);
    setTab(route);
  };

  // ---- DESKTOP SHELL (`>= 900px`): exact port of original `apps/client/src/AppShell.tsx` ----
  const pendingDeviceJoins = source.pendingDeviceJoins?.() ?? [];
  const deviceApprovalDialog =
    pendingDeviceJoins.length > 0 && source.respondDeviceJoin ? (
      <DeviceApprovalModal
        joins={pendingDeviceJoins}
        onRespond={(id, approve) => source.respondDeviceJoin!(id, approve)}
      />
    ) : null;

  if (isDesktop) {
    if (desktopSettings) {
      return (
        <div className="bosun-desktop-app" data-testid="bosun-app-shell">
          <DesktopSettingsPage
            source={source}
            initialSection={desktopSettings.section}
            {...(desktopSettings.machineId ? { initialMachineId: desktopSettings.machineId } : {})}
            onClose={() => setDesktopSettings(null)}
            onOpenUsage={() => {
              setDesktopSettings(null);
              setCreatingThread(false);
              setTab("usage");
            }}
            onSwitchToSignIn={() => void handleSignOut()}
            {...(pushEnvOverride ? { pushEnvOverride } : {})}
          />
          {deviceApprovalDialog}
        </div>
      );
    }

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
    const desktopRoute: DesktopRoute = creatingThread ? "new" : tab === "settings" ? "threads" : tab;

    const mainW = usageAvailableWidth(windowWidth, sidebarOpen, true, 280);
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
      refreshing: usageRefreshing,
      onRefresh: async () => {
        setUsageRefreshing(true);
        try {
          await source.refreshUsage();
        } finally {
          setUsageRefreshing(false);
        }
      },
      onClose: () => {
        setCreatingThread(false);
        setTab("threads");
      },
    };
    const usageAvailableRuntimes: RuntimeLabel[] =
      usageBaseSnap && usageBaseSnap.activeRuntimes.length > 0
        ? usageBaseSnap.activeRuntimes
        : (["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]);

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
            onOpenProjectsSettings={() => {
              setPaletteOpen(false);
              setDesktopSettings({ section: "projects" });
            }}
            {...(isNativeLocal ? { onSignIn: () => void handleSignOut() } : {})}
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
            {...(desktopRoute === "usage"
              ? {
                  usageLeft: (
                    <UsageBarLeft
                      source={source}
                      controller={usageController}
                      machineFilterSupported={usageCaps.machineFilter}
                      availableRuntimes={usageAvailableRuntimes}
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
                <TasksTab source={source} desktop onOpenThread={id => openThread(id)} />
              )}

              {desktopRoute === "usage" && (
                <UsageTab
                  source={source}
                  desktop
                  controller={usageController}
                  availableWidth={mainW}
                  sidebarOpen={sidebarOpen}
                  dataVersion={tick}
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
            mainWidth={mainW}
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
        {deviceApprovalDialog}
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
            <UsageTab source={source} dataVersion={tick} />
          </div>
        )}

        {tab === "settings" && (
          <div className="shell-detail-pane">
            <SettingsTab
              source={source}
              subpage={settingsSubpage}
              onNavigate={setSettingsSubpage}
              onSwitchToSignIn={() => void handleSignOut()}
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
      {deviceApprovalDialog}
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
