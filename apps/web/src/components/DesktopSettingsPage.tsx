import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  ChevronLeft,
  Cpu,
  Folder,
  LogOut,
  MessageSquare,
  Monitor,
  Palette,
  PanelLeft,
  Search,
  Share,
  Shield,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import {
  detectWebPushEnvironment,
  PERMISSION_MODE_META,
  runtimeMeta,
  urlBase64ToUint8Array,
  visibleMachineRuntimes,
  WebAccountClient,
  type BosunDataSource,
  type Machine,
  type SendKeyPreference,
  type ThemePreference,
  type UsageChartStyle,
  type WorkspaceCleanupAfter,
} from "@bosun/client-core";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences, type DuringRunPreference } from "../state/preferences.tsx";
import { isMacDesktopBridge, handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { StatusDot } from "./Primitives.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";

export type DesktopSettingsPageId =
  | "account"
  | "runtimes"
  | "machines"
  | "projects"
  | "permissions"
  | "general"
  | "chat"
  | "usage-sources"
  | "privacy";

export type DesktopSettingsSection =
  | DesktopSettingsPageId
  | "appearance"
  | "notifications"
  | "about";

const NAV_GROUPS = ["账号", "Agent 与环境", "应用", "数据与工具"] as const;

interface NavItem {
  id: DesktopSettingsPageId;
  label: string;
  group: number;
  keywords: string;
}

const NAVIGATION: readonly NavItem[] = [
  { id: "account", label: "账号与设备", group: 0, keywords: "登录方式 同步 中继 恢复码 密钥 退出" },
  { id: "runtimes", label: "运行时", group: 1, keywords: "智能体 agent 登录 版本 Claude Code Codex Antigravity" },
  { id: "machines", label: "机器与服务", group: 1, keywords: "本机 bosund 自动清理 工作区 在线 离线" },
  { id: "projects", label: "项目与工作区", group: 1, keywords: "仓库 工作树 branch 清理" },
  { id: "permissions", label: "权限与 MCP", group: 1, keywords: "审批规则 权限上限 自动编辑 严格审批 服务器" },
  { id: "general", label: "通用与外观", group: 2, keywords: "主题 配色 深色 浅色 跟随系统 发送快捷键 快捷键" },
  { id: "chat", label: "对话与通知", group: 2, keywords: "聊天 排队 插话 通知 Web Push 推送 锁屏" },
  { id: "usage-sources", label: "用量与来源", group: 3, keywords: "用量 图表样式 泳道 堆叠 累计 矩阵 来源" },
  { id: "privacy", label: "隐私、存储与导入", group: 3, keywords: "隐私与加密 端到端加密 中继 关于 版本" },
];

const PARENT_OF: Partial<Record<DesktopSettingsSection, DesktopSettingsPageId>> = {
  appearance: "general",
  notifications: "chat",
  about: "privacy",
};

const SUB_TABS: Partial<Record<DesktopSettingsPageId, readonly { id: DesktopSettingsSection; label: string }[]>> = {
  chat: [
    { id: "chat", label: "对话" },
    { id: "notifications", label: "通知与锁屏" },
  ],
  privacy: [
    { id: "privacy", label: "隐私与加密" },
    { id: "about", label: "关于" },
  ],
};

const CLEANUP_CHOICES: readonly { value: WorkspaceCleanupAfter; label: string }[] = [
  { value: "off", label: "不自动清理" },
  { value: "1h", label: "1 小时后清理" },
  { value: "2h", label: "2 小时后清理" },
  { value: "6h", label: "6 小时后清理" },
  { value: "24h", label: "24 小时后清理" },
];

const CONNECTION_LABELS: Record<string, string> = {
  connected: "在线",
  connecting: "正在连接",
  reconnecting: "重新连接中",
  offline: "离线",
  needs_recovery: "需要恢复同步",
};

function NavIcon({ id, active }: { id: DesktopSettingsPageId; active: boolean }) {
  const color = active ? "var(--title)" : "var(--subtitle)";
  const props = { size: 16, strokeWidth: 1.8, style: { color, flexShrink: 0 } };
  switch (id) {
    case "account":
      return <User {...props} />;
    case "runtimes":
      return <Cpu {...props} />;
    case "machines":
      return <Monitor {...props} />;
    case "projects":
      return <Folder {...props} />;
    case "permissions":
      return <Shield {...props} />;
    case "general":
      return <Palette {...props} />;
    case "chat":
      return <MessageSquare {...props} />;
    case "usage-sources":
      return <BarChart3 {...props} />;
    case "privacy":
      return <ShieldCheck {...props} />;
  }
}

function SettingSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="bosun-settings-section">
      <div className="bosun-settings-section__head">
        <h2 className="bosun-settings-section__title">{title}</h2>
        {action && <div style={{ flexShrink: 0 }}>{action}</div>}
      </div>
      <div>{children}</div>
    </section>
  );
}

function SettingRow({
  label,
  detail,
  last = false,
  children,
}: {
  label: string;
  detail?: string;
  last?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`bosun-setting-row${last ? " bosun-setting-row--last" : ""}`}>
      <div className="bosun-setting-row__info">
        <div className="bosun-setting-row__label">{label}</div>
        {detail && <div className="bosun-setting-row__detail">{detail}</div>}
      </div>
      <div className="bosun-setting-row__control">{children}</div>
    </div>
  );
}

/** Exact port of `apps/client/src/ui/settings/AppearancePage.tsx` 3-card visual theme picker. */
function ThemePreviewCards({
  value,
  onChange,
}: {
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
}) {
  const modes: { id: ThemePreference; label: string }[] = [
    { id: "light", label: "浅色" },
    { id: "dark", label: "深色" },
    { id: "system", label: "跟随系统" },
  ];

  const renderHalf = (dark: boolean) => (
    <span
      className="bosun-theme-card__half"
      style={{
        background: dark ? "#1d1d1c" : "#fbfaf9",
      }}
    >
      <span
        className="bosun-theme-card__bar"
        style={{ width: "66%", background: dark ? "#fbfaf9" : "#1d1d1c" }}
      />
      <span
        className="bosun-theme-card__bar"
        style={{ width: "100%", background: dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.22)" }}
      />
      <span
        className="bosun-theme-card__bar"
        style={{ width: "50%", background: dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)" }}
      />
    </span>
  );

  return (
    <div role="radiogroup" aria-label="配色" data-testid="appearance-mode" className="bosun-theme-cards">
      {modes.map(m => {
        const active = value === m.id;
        return (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={active}
            data-testid={`appearance-mode:${m.id}`}
            className={`bosun-theme-card${active ? " bosun-theme-card--active" : ""}`}
            onClick={() => onChange(m.id)}
          >
            <span className={`bosun-theme-card__preview${active ? " bosun-theme-card__preview--active" : ""}`}>
              {m.id !== "dark" && renderHalf(false)}
              {m.id !== "light" && renderHalf(true)}
            </span>
            <span className="bosun-theme-card__label">{m.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Exact desktop port of `apps/client/src/ui/settings/SettingsPage.tsx`.
 * Replaces the main workspace + thread sidebar with a searchable 248px grouped nav,
 * top bar back/close controls, and centered 748px detail column.
 */
export function DesktopSettingsPage({
  source,
  initialSection = "chat",
  initialMachineId,
  onClose,
  onOpenUsage,
  onSwitchToSignIn,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  initialSection?: DesktopSettingsSection;
  initialMachineId?: string;
  onClose: () => void;
  onOpenUsage: () => void;
  onSwitchToSignIn: () => void;
  pushEnvOverride?: ReturnType<typeof detectWebPushEnvironment>;
}) {
  const {
    theme,
    setTheme,
    usageChartStyle,
    setUsageChartStyle,
    sendKey,
    setSendKey,
    duringRun,
    setDuringRun,
    relayUrl,
    setRelayUrl,
  } = usePreferences();

  const machines = source.machines();
  const devices = source.devices();
  const activeDevices = devices.filter(d => d.revokedAt === undefined);
  const removedDevices = devices.filter(d => d.revokedAt !== undefined);
  const pushEnv = useMemo(() => pushEnvOverride ?? detectWebPushEnvironment(), [pushEnvOverride]);
  const macInset = isMacDesktopBridge();

  const [section, setSection] = useState<DesktopSettingsSection>(initialSection);
  const [selectedMachineId, setSelectedMachineId] = useState<string>(
    initialMachineId ?? machines[0]?.id ?? "",
  );
  const [navOpen, setNavOpen] = useState(true);
  const [search, setSearch] = useState("");
  const [relayDraft, setRelayDraft] = useState(relayUrl);
  const [relaySavedNote, setRelaySavedNote] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const [cleanupBusyId, setCleanupBusyId] = useState<string | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (initialMachineId) setSelectedMachineId(initialMachineId);
  }, [initialMachineId]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [section, selectedMachineId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Escape closes Settings; ⌘F focuses the settings search input (matching `SettingsPage.tsx:97-100`).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setNavOpen(true);
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const currentPage: DesktopSettingsPageId = PARENT_OF[section] ?? (section as DesktopSettingsPageId);
  const activeMachine: Machine | undefined =
    machines.find(m => m.id === selectedMachineId) ?? machines[0];
  const compact = windowWidth < 768;
  const pageTitle = NAVIGATION.find(item => item.id === currentPage)?.label ?? "设置";
  const subTabs = SUB_TABS[currentPage] ?? [];

  const q = search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(q);
  const isListed = (item: NavItem) =>
    !q ||
    matches(item.label) ||
    matches(item.keywords) ||
    (item.id === "machines" && machines.some(m => matches(m.name)));
  const nothingListed = Boolean(q) && !NAVIGATION.some(isListed);

  const selectNav = (item: NavItem) => {
    const hitTab = q ? SUB_TABS[item.id]?.find(t => matches(t.label)) : undefined;
    setSection(hitTab ? hitTab.id : item.id);
  };

  const handleResetChat = () => {
    setSendKey("enter");
    setDuringRun("queue");
  };

  const handleCleanupChange = async (machineId: string, after: WorkspaceCleanupAfter) => {
    setCleanupBusyId(machineId);
    setCleanupError(null);
    try {
      await source.setWorkspaceCleanup(machineId, after);
    } catch {
      setCleanupError("未能保存自动清理设置，请重试。");
    } finally {
      setCleanupBusyId(null);
    }
  };

  const handleTogglePush = async () => {
    if (pushEnabled) {
      await source.registerWebPush?.(null);
      setPushEnabled(false);
      setPushStatus("已关闭 Web Push 审批推送。");
      return;
    }

    if (source.mode === "demo") {
      await source.registerWebPush?.({
        endpoint: "https://push.demo.bosun.sh/sub/demo",
        p256dh: "demo_p256dh",
        auth: "demo_auth",
      });
      setPushEnabled(true);
      setPushStatus("已开启审批通知提醒。");
      return;
    }

    try {
      if (!pushEnv.supported) {
        setPushStatus("当前浏览器环境不支持 Web Push。");
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushStatus("通知权限未授予，请在系统设置中开启通知权限。");
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const client = new WebAccountClient({ relayUrl });
      const vapidKey = await client.fetchVapidPublicKey();
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
      const json = sub.toJSON();
      if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
        await source.registerWebPush?.({
          endpoint: json.endpoint,
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
        });
        setPushEnabled(true);
        setPushStatus("已开启审批通知提醒（不含对话明文）。");
      }
    } catch (err) {
      setPushStatus(err instanceof Error ? err.message : "订阅 Web Push 失败。");
    }
  };

  const shortcutRows = useMemo(
    () => [
      { id: "send", label: "发送消息", keys: sendKey === "mod_enter" ? "⌘↵" : "Enter" },
      { id: "newline", label: "换行", keys: sendKey === "mod_enter" ? "Enter" : "⇧Enter" },
      { id: "alternate-send", label: "运行中切换排队 / 插话", keys: "⇧⌘↵" },
      { id: "search", label: "命令面板与全局搜索", keys: "⌘K" },
      { id: "new-thread", label: "新建线程", keys: "⌘N" },
      { id: "find", label: "在当前对话中查找", keys: "⌘F" },
      { id: "next-attention", label: "跳转到下一项待处理", keys: "⇧⌘A" },
      { id: "settings", label: "打开 / 关闭设置", keys: "⌘," },
    ],
    [sendKey],
  );

  const isDesktopBridge = isMacDesktopBridge();
  const connectionState = source.connection();
  const isDemo = source.mode === "demo";
  const accountInitial = (source.accountId ?? "B").slice(0, 1).toUpperCase();
  const runtimeModeLabel = isDemo
    ? "演示模式（本地模拟）"
    : connectionState === "connected"
      ? "实时中继会话"
      : CONNECTION_LABELS[connectionState] ?? connectionState;

  return (
    <div className="bosun-settings-shell" data-testid="chat-settings">
      {/* Left 248px searchable grouped navigation (`SettingsPage.tsx:167-239`) */}
      {!compact && navOpen && (
        <aside className="bosun-settings-nav" data-testid="settings-navigation">
          <div
            className="bosun-settings-nav__header"
            style={{ paddingLeft: macInset ? 80 : 12 }}
            onMouseDown={handleWindowDragMouseDown}
            onDoubleClick={handleWindowDragDoubleClick}
          >
            <button
              type="button"
              data-testid="settings-back"
              aria-label="返回应用"
              className="bosun-settings-back-btn"
              onClick={onClose}
            >
              <ChevronLeft size={16} strokeWidth={1.8} />
              <span>返回应用</span>
            </button>
            <button
              type="button"
              data-testid="settings-toggle-sidebar"
              aria-label="隐藏侧边栏"
              aria-pressed
              className="bosun-chrome-icon-btn bosun-chrome-icon-btn--active"
              onClick={() => setNavOpen(false)}
            >
              <PanelLeft size={16} strokeWidth={1.8} />
            </button>
          </div>

          <div className="bosun-settings-search-wrap">
            <Search size={15} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
            <input
              ref={searchInputRef}
              type="search"
              data-testid="settings-search"
              aria-label="搜索设置"
              placeholder="搜索设置"
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="bosun-settings-search-input"
            />
            <span className="mono" style={{ fontSize: 11, color: "var(--helper)", flexShrink: 0 }}>
              ⌘F
            </span>
          </div>

          <div className="bosun-settings-nav__scroll">
            {nothingListed && (
              <div data-testid="settings-search-empty" className="bosun-settings-nav__empty">
                没有匹配的设置
              </div>
            )}

            {NAV_GROUPS.map((groupLabel, groupIdx) => {
              const items = NAVIGATION.filter(item => item.group === groupIdx && isListed(item));
              if (items.length === 0) return null;
              return (
                <div key={groupLabel} className="bosun-settings-nav__group">
                  <div data-testid={`settings-group:${groupIdx}`} className="bosun-settings-nav__group-label">
                    {groupLabel}
                  </div>
                  {items.map(item => {
                    const current = currentPage === item.id;
                    const filled = current && !(item.id === "machines" && Boolean(activeMachine));
                    const showMachineSublist =
                      item.id === "machines" && (currentPage === "machines" || Boolean(q));
                    return (
                      <div key={item.id}>
                        <button
                          type="button"
                          data-testid={`settings-nav:${item.id}`}
                          aria-current={current ? "page" : undefined}
                          className={`bosun-settings-nav__item${filled ? " bosun-settings-nav__item--filled" : ""}${current ? " bosun-settings-nav__item--current" : ""}`}
                          onClick={() => selectNav(item)}
                        >
                          {item.id === "account" && source.accountId ? (
                            <span className="bosun-settings-avatar">{accountInitial}</span>
                          ) : (
                            <NavIcon id={item.id} active={current} />
                          )}
                          <span className="truncate">{item.label}</span>
                        </button>

                        {showMachineSublist && machines.length > 0 && (
                          <div className="bosun-settings-machine-list">
                            {machines
                              .filter(m => !q || matches(m.name) || matches("机器"))
                              .map(m => {
                                const mActive = currentPage === "machines" && activeMachine?.id === m.id;
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    data-testid={`settings-machine:${m.id}`}
                                    aria-current={mActive ? "page" : undefined}
                                    className={`bosun-settings-machine-item${mActive ? " bosun-settings-machine-item--active" : ""}`}
                                    onClick={() => {
                                      setSelectedMachineId(m.id);
                                      setSection("machines");
                                    }}
                                  >
                                    <StatusDot tone={m.online ? "success" : "neutral"} />
                                    <span
                                      className="truncate"
                                      style={{
                                        color: mActive
                                          ? "var(--title)"
                                          : m.online
                                            ? "var(--subtitle)"
                                            : "var(--description)",
                                      }}
                                    >
                                      {m.name}
                                    </span>
                                  </button>
                                );
                              })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </aside>
      )}

      {/* Right Settings Main Column (`SettingsPage.tsx:241-378`) */}
      <div className="bosun-settings-main">
        <header
          className="bosun-topbar bosun-settings-topbar"
          style={{ paddingLeft: (compact || !navOpen) && macInset ? 80 : 18 }}
          onMouseDown={handleWindowDragMouseDown}
          onDoubleClick={handleWindowDragDoubleClick}
        >
          <div className="bosun-topbar__left">
            {(compact || !navOpen) && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 8 }}>
                {!compact && (
                  <button
                    type="button"
                    data-testid="settings-toggle-sidebar"
                    aria-label="显示侧边栏"
                    className="bosun-chrome-icon-btn"
                    onClick={() => setNavOpen(true)}
                  >
                    <PanelLeft size={16} strokeWidth={1.8} />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="settings-back"
                  aria-label="返回聊天"
                  className="bosun-chrome-icon-btn"
                  onClick={onClose}
                >
                  <ChevronLeft size={16} strokeWidth={1.8} />
                </button>
              </div>
            )}

            {currentPage === "machines" && activeMachine && (
              <div className="bosun-breadcrumb" data-testid="settings-machine-crumb">
                <span style={{ fontSize: 14, color: "var(--description)", flexShrink: 0 }}>机器</span>
                <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
                <span className="truncate" style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>
                  {activeMachine.name}
                </span>
              </div>
            )}
          </div>

          <div className="bosun-topbar__right" data-testid="settings-topbar-actions">
            {section === "chat" && (
              <button
                type="button"
                data-testid="settings-reset"
                className="btn btn--ghost btn--sm"
                style={{ minHeight: 30, padding: "0 10px", fontSize: 12.5 }}
                onClick={handleResetChat}
              >
                恢复默认
              </button>
            )}
            <button
              type="button"
              data-testid="chat-settings-close"
              aria-label="关闭设置"
              title="关闭设置 (Esc)"
              className="bosun-chrome-icon-btn"
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>
        </header>

        {/* Compact width fallback selector (`SettingsPage.tsx:276-290`) */}
        {compact && (
          <div className="bosun-settings-compact-bar">
            <select
              aria-label="设置页面"
              data-testid="settings-section-select"
              className="bosun-settings-select"
              value={currentPage}
              onChange={e => setSection(e.target.value as DesktopSettingsPageId)}
            >
              {NAVIGATION.map(item => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
            {currentPage === "machines" && machines.length > 0 && (
              <select
                aria-label="机器"
                data-testid="settings-machine-select"
                className="bosun-settings-select"
                value={activeMachine?.id ?? ""}
                onChange={e => setSelectedMachineId(e.target.value)}
              >
                {machines.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <div ref={scrollRef} className="scroll-body bosun-settings-panel" data-testid="settings-panel">
          <div className="bosun-settings-content">
            <div className="bosun-settings-page-head">
              <div className="bosun-settings-page-head__row">
                <h1 className="bosun-settings-page-title">{pageTitle}</h1>
                {currentPage === "usage-sources" && (
                  <button
                    type="button"
                    data-testid="settings-open-usage"
                    className="btn btn--ghost btn--sm"
                    style={{ minHeight: 30, padding: "0 10px", fontSize: 12.5 }}
                    onClick={onOpenUsage}
                  >
                    查看用量页 →
                  </button>
                )}
              </div>
              {subTabs.length > 0 && (
                <DesktopSegGroup<DesktopSettingsSection>
                  label={pageTitle}
                  testId="settings-tab"
                  role="tablist"
                  value={section}
                  options={subTabs.map(t => ({
                    id: t.id,
                    label: t.label,
                    testId: `settings-tab:${t.id}`,
                  }))}
                  onChange={setSection}
                />
              )}
            </div>

            {/* ---- 1. 账号与设备 ---- */}
            {currentPage === "account" && (
              <div data-testid="settings-account-page" className="bosun-settings-body">
                <SettingSection title="当前会话">
                  <SettingRow label="运行模式">
                    <span className="badge badge--neutral" data-testid="settings-runtime-mode">
                      {runtimeModeLabel}
                    </span>
                  </SettingRow>
                  <SettingRow label="账号 ID">
                    <span className="mono" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                      {source.accountId ?? "—"}
                    </span>
                  </SettingRow>
                  <SettingRow
                    label="服务器地址"
                    detail={
                      isDemo
                        ? "当前为演示模式，保存的地址仅在切换到账号登录时生效。"
                        : "修改后将在下次重新连接时生效。"
                    }
                    last
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input
                        type="url"
                        aria-label="中继地址"
                        className="field mono"
                        style={{ width: 260, minHeight: 34, fontSize: 12.5 }}
                        value={relayDraft}
                        onChange={e => {
                          setRelayDraft(e.target.value);
                          setRelaySavedNote(false);
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        style={{ minHeight: 34 }}
                        onClick={() => {
                          setRelayUrl(relayDraft.trim());
                          setRelaySavedNote(true);
                        }}
                      >
                        {relaySavedNote ? "已保存" : "保存"}
                      </button>
                    </div>
                  </SettingRow>
                </SettingSection>

                <SettingSection title={`${isDemo ? "示例设备列表" : "已授权设备"} (${activeDevices.length})`}>
                  {activeDevices.length === 0 ? (
                    <div style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}>
                      暂无已授权设备。
                    </div>
                  ) : (
                    activeDevices.map((dev, idx) => (
                      <SettingRow
                        key={dev.device}
                        label={`${dev.name}${dev.current ? "（当前设备）" : ""}`}
                        detail={[
                          dev.platform,
                          dev.securityCode.length > 0
                            ? `${isDemo ? "示例指纹" : "安全码"} ${dev.securityCode.slice(0, 4).join(" ")}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        last={idx === activeDevices.length - 1}
                      >
                        <div
                          data-testid={`settings-active-device:${dev.device}`}
                          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--description)" }}
                        >
                          {dev.online === true ? (
                            <>
                              <StatusDot tone="success" />
                              <span>在线</span>
                            </>
                          ) : dev.online === false ? (
                            <>
                              <StatusDot tone="neutral" />
                              <span>离线</span>
                            </>
                          ) : (
                            <span>已授权</span>
                          )}
                        </div>
                      </SettingRow>
                    ))
                  )}
                  <p
                    data-testid="settings-pairing-guidance"
                    style={{ margin: "10px 0 0", fontSize: 12.5, lineHeight: 1.5, color: "var(--description)" }}
                  >
                    要在其他设备上使用此账号，请在新设备登录同一邮箱并按提示完成授权。
                  </p>
                </SettingSection>

                {removedDevices.length > 0 && (
                  <SettingSection title={`已移除设备 (${removedDevices.length})`}>
                    {removedDevices.map((dev, idx) => (
                      <SettingRow
                        key={dev.device}
                        label={dev.name}
                        detail={dev.platform}
                        last={idx === removedDevices.length - 1}
                      >
                        <span
                          data-testid={`settings-removed-device:${dev.device}`}
                          style={{ fontSize: 12.5, color: "var(--helper)" }}
                        >
                          已移除
                        </span>
                      </SettingRow>
                    ))}
                  </SettingSection>
                )}

                <SettingSection title="会话操作">
                  <SettingRow
                    label={isDemo ? "切换到实时中继登录" : "退出当前账号"}
                    detail="切换登录不会删除远端机器上的工作区文件。"
                    last
                  >
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      style={{ minHeight: 34 }}
                      data-testid="switch-signin-btn"
                      onClick={onSwitchToSignIn}
                    >
                      <LogOut size={14} strokeWidth={1.8} />
                      <span>{isDemo ? "切换到实时中继登录" : "退出登录"}</span>
                    </button>
                  </SettingRow>
                </SettingSection>
              </div>
            )}

            {/* ---- 2. 运行时 (`RuntimesPage.tsx`) ---- */}
            {currentPage === "runtimes" && (
              <div data-testid="settings-runtimes-page" className="bosun-settings-body">
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: "var(--description)" }}>
                    只有已开启且已登录的运行时，才会出现在首页和模型选择器中。
                  </p>
                  {machines.length > 1 && activeMachine && (
                    <DesktopSegGroup
                      label="选择机器"
                      testId="runtime-machine"
                      role="tablist"
                      value={activeMachine.id}
                      options={machines.map(m => ({ id: m.id, label: m.name }))}
                      onChange={setSelectedMachineId}
                    />
                  )}
                </div>

                {!activeMachine ? (
                  <div style={{ fontSize: 13.5, color: "var(--description)" }}>还没有机器上报运行时。</div>
                ) : (
                  <SettingSection
                    title="已检测运行时"
                    action={
                      <span className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                        {visibleMachineRuntimes(activeMachine).length} 个已就绪
                      </span>
                    }
                  >
                    {activeMachine.runtimes.length === 0 ? (
                      <div style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}>
                        该机器暂未上报运行时清单。
                      </div>
                    ) : (
                      activeMachine.runtimes.map((rt, idx) => {
                        const meta = runtimeMeta(rt.id);
                        const disabled = activeMachine.disabledRuntimes?.includes(rt.id) ?? false;
                        const blocked = activeMachine.blockedRuntimes?.includes(rt.id) ?? false;
                        const ready = !disabled && !blocked && rt.login === "logged_in" && rt.healthy !== false;
                        const statusLabel = blocked
                          ? "已受限"
                          : disabled
                            ? "已停用"
                            : rt.login !== "logged_in"
                              ? "未登录"
                              : rt.healthy === false
                                ? "状态异常"
                                : "已就绪";
                        return (
                          <SettingRow
                            key={rt.id}
                            label={meta.label}
                            detail={[
                              rt.version ? `v${rt.version}` : null,
                              rt.models?.length ? `${rt.models.length} 个模型` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            last={idx === activeMachine.runtimes.length - 1}
                          >
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                              <RuntimeLogo runtime={meta.label} size={16} />
                              <StatusDot tone={ready ? "success" : "neutral"} />
                              <span
                                style={{
                                  fontSize: 12.5,
                                  color: ready ? "var(--subtitle)" : "var(--description)",
                                }}
                              >
                                {statusLabel}
                              </span>
                            </div>
                          </SettingRow>
                        );
                      })
                    )}
                    <p style={{ margin: "12px 0 0", fontSize: 12, lineHeight: 1.5, color: "var(--description)" }}>
                      当前数据源以只读方式展示机器上报的运行时清单；CLI 登录与启停由该机器上的 bosund 守护进程管理。
                    </p>
                  </SettingSection>
                )}
              </div>
            )}

            {/* ---- 3. 机器与服务 (`MachinePage.tsx`) ---- */}
            {currentPage === "machines" && (
              <div data-testid="settings-machine-page" className="bosun-settings-body">
                {!activeMachine ? (
                  <div style={{ fontSize: 13.5, color: "var(--description)" }}>还没有连接机器。</div>
                ) : (
                  <>
                    <SettingSection title="状态">
                      <SettingRow label="连接状态">
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--subtitle)" }}>
                          <StatusDot tone={activeMachine.online ? "success" : "neutral"} />
                          <span>{activeMachine.online ? "在线" : "离线"}</span>
                          <span style={{ color: "var(--description)" }}>· {activeMachine.lastSeen}</span>
                        </div>
                      </SettingRow>
                      <SettingRow label="系统平台">
                        <span style={{ fontSize: 13, color: "var(--subtitle)" }}>{activeMachine.os}</span>
                      </SettingRow>
                      <SettingRow label="权限上限" last>
                        <span style={{ fontSize: 13, color: "var(--subtitle)" }}>
                          {activeMachine.permissionCap
                            ? PERMISSION_MODE_META[activeMachine.permissionCap].label
                            : "完全放行（默认）"}
                        </span>
                      </SettingRow>
                    </SettingSection>

                    <SettingSection title="工作区">
                      <SettingRow
                        label="自动清理隔离工作区"
                        detail={
                          isDesktopBridge
                            ? "桌面桥接模式下由各机器守护进程策略管理。"
                            : "自动清理已完成线程留下的隔离工作树。"
                        }
                        last
                      >
                        <select
                          aria-label="自动清理隔离工作区"
                          data-testid="settings-workspace-cleanup"
                          className="bosun-settings-select"
                          disabled={isDesktopBridge || !activeMachine.online || cleanupBusyId === activeMachine.id}
                          value={activeMachine.workspaceCleanup ?? "24h"}
                          onChange={e =>
                            void handleCleanupChange(activeMachine.id, e.target.value as WorkspaceCleanupAfter)
                          }
                        >
                          {CLEANUP_CHOICES.map(opt => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </SettingRow>
                      {cleanupError && (
                        <div style={{ fontSize: 12.5, color: "var(--danger)", paddingTop: 6 }}>
                          {cleanupError}
                        </div>
                      )}
                    </SettingSection>

                    <SettingSection title={`已登记项目 (${activeMachine.projects.length})`}>
                      {activeMachine.projects.length === 0 ? (
                        <div style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}>
                          该机器尚未登记项目。
                        </div>
                      ) : (
                        activeMachine.projects.map((p, idx) => (
                          <SettingRow
                            key={p.id}
                            label={p.name}
                            {...(p.path ? { detail: p.path } : {})}
                            last={idx === activeMachine.projects.length - 1}
                          >
                            {p.branch ? (
                              <span className="badge badge--neutral mono">{p.branch}</span>
                            ) : (
                              <span style={{ fontSize: 12.5, color: "var(--description)" }}>—</span>
                            )}
                          </SettingRow>
                        ))
                      )}
                    </SettingSection>

                    <SettingSection title={`可用运行时 (${visibleMachineRuntimes(activeMachine).length})`}>
                      {visibleMachineRuntimes(activeMachine).length === 0 ? (
                        <div style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}>
                          暂无已开启且已登录的可用运行时。
                        </div>
                      ) : (
                        visibleMachineRuntimes(activeMachine).map((rt, idx, arr) => {
                          const meta = runtimeMeta(rt.id);
                          return (
                            <SettingRow
                              key={rt.id}
                              label={meta.label}
                              {...(rt.version ? { detail: `v${rt.version}` } : {})}
                              last={idx === arr.length - 1}
                            >
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <RuntimeLogo runtime={meta.label} size={15} />
                                <span style={{ fontSize: 12.5, color: "var(--subtitle)" }}>已就绪</span>
                              </div>
                            </SettingRow>
                          );
                        })
                      )}
                    </SettingSection>
                  </>
                )}
              </div>
            )}

            {/* ---- 4. 项目与工作区 (`ProjectsPage.tsx`) ---- */}
            {currentPage === "projects" && (
              <div data-testid="settings-projects-page" className="bosun-settings-body">
                <SettingSection title="已登记项目">
                  {machines.every(m => m.projects.length === 0) ? (
                    <div style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}>
                      暂无已登记项目。
                    </div>
                  ) : (
                    machines.flatMap(m =>
                      m.projects.map(p => ({ machine: m, project: p })),
                    ).map(({ machine: m, project: p }, idx, arr) => (
                      <SettingRow
                        key={`${m.id}:${p.id}`}
                        label={p.name}
                        detail={[m.name, p.path].filter(Boolean).join(" · ")}
                        last={idx === arr.length - 1}
                      >
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {p.branch && <span className="badge badge--neutral mono">{p.branch}</span>}
                          {p.dirty && <span className="badge badge--warning">未提交改动</span>}
                        </div>
                      </SettingRow>
                    ))
                  )}
                </SettingSection>

                <SettingSection title="隔离工作区自动清理">
                  {machines.map((m, idx) => (
                    <SettingRow
                      key={m.id}
                      label={m.name}
                      detail={m.online ? `${m.os} · 在线` : `${m.os} · 离线`}
                      last={idx === machines.length - 1}
                    >
                      <select
                        aria-label={`${m.name} 自动清理隔离工作区`}
                        className="bosun-settings-select"
                        disabled={isDesktopBridge || !m.online || cleanupBusyId === m.id}
                        value={m.workspaceCleanup ?? "24h"}
                        onChange={e =>
                          void handleCleanupChange(m.id, e.target.value as WorkspaceCleanupAfter)
                        }
                      >
                        {CLEANUP_CHOICES.map(opt => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </SettingRow>
                  ))}
                </SettingSection>
              </div>
            )}

            {/* ---- 5. 权限与 MCP (`PermissionsPage.tsx`) ---- */}
            {currentPage === "permissions" && (
              <div data-testid="settings-permissions-page" className="bosun-settings-body">
                <SettingSection title="机器权限上限">
                  {machines.length === 0 ? (
                    <div style={{ fontSize: 13, color: "var(--description)" }}>暂无机器权限策略数据。</div>
                  ) : (
                    machines.map((m, idx) => (
                      <SettingRow
                        key={m.id}
                        label={m.name}
                        detail={m.online ? `${m.os} · 在线` : `${m.os} · 离线`}
                        last={idx === machines.length - 1}
                      >
                        <span className="badge badge--neutral">
                          {m.permissionCap ? PERMISSION_MODE_META[m.permissionCap].label : "完全放行"}
                        </span>
                      </SettingRow>
                    ))
                  )}
                </SettingSection>

                <SettingSection title="审批规则与 MCP 服务器">
                  <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: "var(--description)" }}>
                    单条自定义审批规则与 MCP 工具权限配置当前由各机器本地守护进程策略控制，尚未接入当前 Web/桌面桥接协议接口；日常线程默认使用 Auto 自动编辑并严格受上述机器与运行时权限上限约束。
                  </p>
                </SettingSection>
              </div>
            )}

            {/* ---- 6. 通用与外观 (`AppearancePage.tsx` + `GeneralPage.tsx`) ---- */}
            {currentPage === "general" && (
              <div data-testid="settings-general-page" className="bosun-settings-body">
                <SettingSection title="主题">
                  <ThemePreviewCards value={theme} onChange={setTheme} />
                </SettingSection>

                <SettingSection title="通用">
                  <SettingRow
                    label="发送快捷键"
                    detail={sendKey === "mod_enter" ? "⌘↵ 发送，Enter 换行" : "Enter 发送，⇧Enter 换行"}
                    last
                  >
                    <DesktopSegGroup<SendKeyPreference>
                      label="发送快捷键"
                      testId="chat-setting:sendShortcut"
                      value={sendKey}
                      options={[
                        { id: "enter", label: "Enter 发送" },
                        { id: "mod_enter", label: "⌘↵ 发送" },
                      ]}
                      onChange={setSendKey}
                    />
                  </SettingRow>
                </SettingSection>

                <SettingSection title="快捷键">
                  {shortcutRows.map((row, idx) => (
                    <SettingRow key={row.id} label={row.label} last={idx === shortcutRows.length - 1}>
                      <span data-testid={`shortcut:${row.id}`} className="mono" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                        {row.keys}
                      </span>
                    </SettingRow>
                  ))}
                </SettingSection>
              </div>
            )}

            {/* ---- 7. 对话与通知 (`ChatPage.tsx` + `Notifications`) ---- */}
            {section === "chat" && (
              <div data-testid="settings-chat-page" className="bosun-settings-body">
                <SettingSection title="回复生成中再发消息">
                  <SettingRow
                    label="默认行为"
                    detail="插话会让当前回复立刻参考新消息；排队会等这轮结束再发。按 ⇧⌘↵ 对单条消息用另一种。"
                    last
                  >
                    <DesktopSegGroup<DuringRunPreference>
                      label="默认行为"
                      testId="chat-setting:duringRun"
                      value={duringRun}
                      options={[
                        { id: "steer", label: "插话" },
                        { id: "queue", label: "排队" },
                      ]}
                      onChange={setDuringRun}
                    />
                  </SettingRow>
                </SettingSection>
              </div>
            )}

            {section === "notifications" && (
              <div data-testid="settings-notifications-page" className="bosun-settings-body">
                {pushEnv.needsIosHomeScreenInstall && (
                  <div
                    data-testid="ios-pwa-guide"
                    style={{
                      padding: "12px 14px",
                      borderRadius: 12,
                      background: "var(--info-bg)",
                      border: "1px solid var(--info-border)",
                      color: "var(--info-fg)",
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 10,
                    }}
                  >
                    <Share size={16} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span style={{ fontSize: 13, lineHeight: 1.5 }}>
                      在 Safari 点击分享 → 添加到主屏幕即可接收审批推送
                    </span>
                  </div>
                )}

                <SettingSection title="推送通知">
                  <SettingRow
                    label="Web Push 审批推送"
                    detail="仅发送固定泛型提醒，推送服务器无法读取任何对话或命令明文。"
                  >
                    <button
                      type="button"
                      role="switch"
                      aria-checked={pushEnabled}
                      data-testid="web-push-toggle"
                      className={pushEnabled ? "btn btn--primary btn--sm" : "btn btn--secondary btn--sm"}
                      style={{ minHeight: 32 }}
                      onClick={() => void handleTogglePush()}
                    >
                      {pushEnabled ? "已开启" : "开启"}
                    </button>
                  </SettingRow>
                  <SettingRow label="浏览器通知权限" last>
                    <span style={{ fontSize: 13, color: "var(--description)" }}>
                      {pushEnv.permission === "granted"
                        ? "已允许"
                        : pushEnv.permission === "denied"
                          ? "已拒绝"
                          : pushEnv.permission === "default"
                            ? "未询问"
                            : "当前环境不支持"}
                    </span>
                  </SettingRow>
                </SettingSection>
                {pushStatus && <div style={{ fontSize: 13, color: "var(--subtitle)" }}>{pushStatus}</div>}
              </div>
            )}

            {/* ---- 8. 用量与来源 (`UsageSources.tsx`) ---- */}
            {currentPage === "usage-sources" && (
              <div data-testid="settings-usage-sources-page" className="bosun-settings-body">
                <SettingSection title="图表显示">
                  <SettingRow
                    label="用量图表样式"
                    detail="控制用量页历史趋势图的呈现方式。"
                    last
                  >
                    <DesktopSegGroup<UsageChartStyle>
                      label="用量图表样式"
                      testId="chart-style-segments"
                      value={usageChartStyle}
                      options={[
                        { id: "swimlanes", label: "多 Agent 泳道" },
                        { id: "stacked", label: "交互堆叠细柱" },
                        { id: "cumulative_matrix", label: "累计与活跃矩阵" },
                      ]}
                      onChange={setUsageChartStyle}
                    />
                  </SettingRow>
                </SettingSection>

                <SettingSection title="外部用量来源">
                  <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: "var(--description)" }}>
                    自定义中转站 / HTTP JSON 用量来源的新增与删除由守护进程 `machineSettings.usageSources` 命令管理，当前 Web/桌面桥接接口暂未开放该写入操作。
                  </p>
                </SettingSection>
              </div>
            )}

            {/* ---- 9. 隐私、存储与导入 (`PrivacyPage.tsx` + `AboutPage.tsx`) ---- */}
            {section === "privacy" && (
              <div data-testid="settings-privacy-page" className="bosun-settings-body">
                <SettingSection title="传输与加密">
                  <SettingRow label="当前会话传输">
                    <span data-testid="settings-privacy-transport" style={{ fontSize: 13.5, color: "var(--subtitle)" }}>
                      {isDemo
                        ? "演示模式（未连接外部中继）"
                        : isDesktopBridge
                          ? "本机桌面宿主桥接（127.0.0.1 令牌鉴权）"
                          : connectionState === "connected"
                            ? "已连接中继（端到端加密）"
                            : CONNECTION_LABELS[connectionState] ?? connectionState}
                    </span>
                  </SettingRow>
                  <SettingRow label="中继">
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <StatusDot tone={!isDemo && connectionState === "connected" ? "success" : "neutral"} />
                      <span data-testid="settings-privacy-connection" style={{ fontSize: 12, color: "var(--description)" }}>
                        {isDemo ? "未连接（演示数据）" : CONNECTION_LABELS[connectionState] ?? connectionState}
                      </span>
                      <span className="mono" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                        {isDemo ? "—" : source.relayUrl ?? relayUrl}
                      </span>
                    </div>
                  </SettingRow>
                  <SettingRow label="设备密钥存储" last>
                    <span style={{ fontSize: 13.5, color: "var(--subtitle)" }}>
                      {isDemo ? "演示模式无持久密钥" : isDesktopBridge ? "系统钥匙串保护" : "浏览器受保护本地存储"}
                    </span>
                  </SettingRow>
                </SettingSection>

                <SettingSection title="数据">
                  <SettingRow label="使用数据和崩溃报告">
                    <span style={{ fontSize: 13.5, color: "var(--subtitle)" }}>不发送</span>
                  </SettingRow>
                  <SettingRow
                    label="端到端加密"
                    detail="对话内容与操作审批仅在已授权设备间加密传输，中继服务器无法读取明文。浏览器访问受当前站点安全边界保护。"
                    last
                  >
                    <span style={{ fontSize: 13, color: "var(--subtitle)" }}>已启用</span>
                  </SettingRow>
                </SettingSection>
              </div>
            )}

            {section === "about" && (
              <div data-testid="settings-about-page" className="bosun-settings-body">
                <SettingSection title="Bosun">
                  <SettingRow label="客户端模式">
                    <span className="mono" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                      {isDesktopBridge ? "Bosun Desktop (WKWebView)" : "Bosun Web"}
                    </span>
                  </SettingRow>
                  <SettingRow label="数据源" last>
                    <span className="mono" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                      {source.mode}
                    </span>
                  </SettingRow>
                </SettingSection>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
