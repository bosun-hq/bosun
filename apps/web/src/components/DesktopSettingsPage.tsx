import React, { useEffect, useRef, useState } from "react";
import { ChevronLeft, PanelLeft, Plus, X } from "lucide-react";
import {
  detectWebPushEnvironment,
  PERMISSION_MODE_META,
  type BosunDataSource,
  type Machine,
  type ThreadId,
  type UsageChartStyle,
  type WorkspaceCleanupAfter,
} from "@bosun/client-core";
import { useLocalMachineAnswer } from "./LocalMachineModal.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { DEFAULT_CHAT, usePreferences } from "../state/preferences.tsx";
import { isShortcut, shortcutHint } from "../state/shortcuts.ts";
import { isMacDesktopBridge, handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { ChoiceSelect, SearchInput } from "./FormControls.tsx";
import { AccountPage } from "../settings/AccountPage.tsx";
import { StateDot } from "../settings/parts.tsx";
import { CLEANUP_CHOICES, MachinePage } from "../settings/MachinePage.tsx";
import { ChatPage } from "../settings/ChatPage.tsx";
import { GeneralPage } from "../settings/GeneralPage.tsx";
import { NotificationsPage } from "../settings/NotificationsPage.tsx";
import { RuntimesPage } from "../settings/RuntimesPage.tsx";
import { LoginMethodsPage } from "../settings/LoginMethodsPage.tsx";
import { isLoopbackBrowserOrigin } from "../screens/SignInScreen.tsx";
import { Icon } from "./Icon.tsx";
import { StatusDot } from "./Primitives.tsx";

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

const CONNECTION_LABELS: Record<string, string> = {
  connected: "在线",
  connecting: "正在连接",
  reconnecting: "重新连接中",
  offline: "离线",
  needs_recovery: "需要恢复同步",
};

const NAV_ICONS: Record<DesktopSettingsPageId, string> = {
  account: "user", runtimes: "runtimes", machines: "monitor", projects: "folder", permissions: "shield",
  general: "contrast", chat: "chat", "usage-sources": "usage", privacy: "privacy",
};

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

function LocalMachineSection({ onAnswer }: { onAnswer: (allow: boolean) => Promise<void> }) {
  const { busy, error, answer } = useLocalMachineAnswer(onAnswer);
  return (
    <SettingSection title="这台电脑">
      <SettingRow
        label="在这台电脑上运行任务"
        detail="安装后台服务并加入你的账号。你的其他设备也可以让智能体在这里工作，退出 Bosun 后服务仍会运行。"
        last
      >
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          data-testid="settings-local-machine-btn"
          disabled={busy !== null}
          onClick={() => void answer(true)}
        >
          {busy === null ? "接入" : "正在接入…"}
        </button>
      </SettingRow>
      {error && (
        <div role="alert" style={{ fontSize: 12.5, color: "var(--danger)" }}>
          {error}
        </div>
      )}
    </SettingSection>
  );
}

/**
 * Exact desktop port of `apps/client/src/ui/settings/SettingsPage.tsx`.
 * Replaces the main workspace + thread sidebar with a searchable 248px grouped nav,
 * top bar back/close controls, and centered 748px detail column.
 */
export function DesktopSettingsPage({
  source,
  accountKey,
  initialSection = "chat",
  initialMachineId,
  activeThreadId = null,
  onClose,
  onOpenUsage,
  onSwitchToSignIn,
  onOpenConnectMachine,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  accountKey: string;
  initialSection?: DesktopSettingsSection;
  initialMachineId?: string;
  activeThreadId?: ThreadId | null;
  onClose: () => void;
  onOpenUsage: () => void;
  onSwitchToSignIn: () => void;
  onOpenConnectMachine?: () => void;
  pushEnvOverride?: ReturnType<typeof detectWebPushEnvironment>;
}) {
  const { usageChartStyle, setUsageChartStyle, relayUrl, setRelayUrl, setDuringRun, setChat } = usePreferences();

  const machines = source.machines();
  const macInset = isMacDesktopBridge();

  const [section, setSection] = useState<DesktopSettingsSection>(initialSection);
  const [selectedMachineId, setSelectedMachineId] = useState<string>(initialMachineId ?? "");
  const [navOpen, setNavOpen] = useState(true);
  const [showLoginMethods, setShowLoginMethods] = useState(false);
  const [search, setSearch] = useState("");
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
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (isShortcut(e, "settings-search")) {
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
    (selectedMachineId ? machines.find(m => m.id === selectedMachineId) : undefined) ??
    machines.find(m => m.isLocal && m.online) ??
    machines.find(m => m.isLocal) ??
    machines[0];
  const loginMethods = currentPage === "account" && showLoginMethods ? source.loginMethods : undefined;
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
    setShowLoginMethods(false);
    setSection(hitTab ? hitTab.id : item.id);
  };

  const handleResetChat = () => {
    const { toolDisplay, executionLocation, announce } = DEFAULT_CHAT;
    setDuringRun("queue");
    setChat({ toolDisplay, executionLocation, announce });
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

  const isDesktopBridge = isMacDesktopBridge();
  const connectionState = source.connection();
  const isDemo = source.mode === "demo";
  const accountProfile = source.account?.();
  const accountInitial = (accountProfile?.name || accountProfile?.email || source.accountId || "B").slice(0, 1).toUpperCase();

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

          <SearchInput
            ref={searchInputRef}
            variant="pill"
            className="bosun-settings-search-wrap"
            testId="settings-search"
            clearTestId="settings-search-clear"
            clearLabel="清空设置搜索"
            ariaLabel="搜索设置"
            placeholder="搜索设置"
            value={search}
            onChange={setSearch}
            trailing={
              <span className="mono" style={{ fontSize: 11, color: "var(--helper)", flexShrink: 0 }}>
                {shortcutHint("settings-search")}
              </span>
            }
          />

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
                            <Icon name={NAV_ICONS[item.id]} size={16} color={current ? "var(--title)" : "var(--subtitle)"} />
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
                                    <StateDot on={m.online} />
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
                                    {m.isLocal && (
                                      <span
                                        data-testid={`settings-machine-local:${m.id}`}
                                        style={{
                                          fontSize: 10.5,
                                          lineHeight: "15px",
                                          padding: "0 5px",
                                          borderRadius: 999,
                                          background: "var(--fill-weak)",
                                          color: "var(--description)",
                                          marginLeft: "auto",
                                          flexShrink: 0,
                                        }}
                                      >
                                        本机
                                      </span>
                                    )}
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

            {loginMethods && (
              <div className="bosun-breadcrumb">
                <span style={{ fontSize: 14, color: "var(--description)", flexShrink: 0 }}>设置</span>
                <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
                <button
                  type="button"
                  data-testid="settings-crumb-account"
                  style={{ fontSize: 14, color: "var(--description)", flexShrink: 0 }}
                  onClick={() => setShowLoginMethods(false)}
                >
                  账号与设备
                </button>
                <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
                <span className="truncate" style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>登录方式</span>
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
            <ChoiceSelect<DesktopSettingsPageId>
              ariaLabel="设置页面"
              testId="settings-section-select"
              align="start"
              value={currentPage}
              options={NAVIGATION.map(item => ({ value: item.id, label: item.label }))}
              onChange={val => setSection(val)}
            />
            {currentPage === "machines" && machines.length > 0 && (
              <ChoiceSelect
                ariaLabel="机器"
                testId="settings-machine-select"
                align="start"
                value={activeMachine?.id ?? ""}
                options={machines.map(m => ({ value: m.id, label: m.name }))}
                onChange={setSelectedMachineId}
              />
            )}
          </div>
        )}

        <div ref={scrollRef} className="scroll-body bosun-settings-panel" data-testid="settings-panel">
          <div className="bosun-settings-content">
            {!loginMethods && <div className="bosun-settings-page-head">
              <div className="bosun-settings-page-head__row">
                <h1 className="bosun-settings-page-title">{pageTitle}</h1>
                {currentPage === "machines" && onOpenConnectMachine && (
                  <button
                    type="button"
                    data-testid="settings-connect-machine-btn"
                    className="btn btn--primary btn--sm"
                    style={{ minHeight: 30, padding: "0 12px", fontSize: 12.5 }}
                    onClick={onOpenConnectMachine}
                  >
                    <Plus size={14} strokeWidth={2} />
                    <span>连接机器</span>
                  </button>
                )}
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
            </div>}

            {/* ---- 1. 账号与设备 ---- */}
            {currentPage === "account" && (loginMethods
              ? <LoginMethodsPage port={loginMethods} />
              : (
                <AccountPage
                  source={source}
                  onSignOut={onSwitchToSignIn}
                  onAddDevice={onOpenConnectMachine}
                  onOpenLoginMethods={() => setShowLoginMethods(true)}
                  // The desktop app connects by itself, so an address kept here would never reach it.
                  onServerChange={isMacDesktopBridge() || source.mode === "demo" ? undefined : setRelayUrl}
                  allowInsecureServer={isLoopbackBrowserOrigin()}
                />
              ))}

            {currentPage === "runtimes" && (
              <RuntimesPage source={source} machine={activeMachine} onSelectMachine={setSelectedMachineId} onOpenUsage={onOpenUsage} />
            )}

            {/* ---- 3. 机器与服务 (`MachinePage.tsx`) ---- */}
            {currentPage === "machines" && (
              <div data-testid="settings-machine-page" className="bosun-settings-body">
                {source.localMachineOffer?.() && source.answerLocalMachineOffer && (
                  <LocalMachineSection onAnswer={allow => source.answerLocalMachineOffer!(allow)} />
                )}
                {!activeMachine ? (
                  <SettingSection title="连接机器">
                    <div
                      data-testid="settings-machines-empty-guide"
                      style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10, padding: "4px 0" }}
                    >
                      <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                        还没有已连接的机器
                      </div>
                      <div style={{ fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
                        点击下方按钮获取支持 Linux / macOS 的安装命令与单次有效配对指令，完成安全验证码核对后即可开始运行任务。
                      </div>
                      {onOpenConnectMachine && (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          data-testid="settings-empty-connect-machine-btn"
                          onClick={onOpenConnectMachine}
                        >
                          <Plus size={14} strokeWidth={2} />
                          <span>连接机器</span>
                        </button>
                      )}
                    </div>
                  </SettingSection>
                ) : <MachinePage source={source} machine={activeMachine} />}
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
                      <ChoiceSelect<WorkspaceCleanupAfter>
                        ariaLabel={`${m.name} 自动清理隔离工作区`}
                        testId={`settings-project-cleanup:${m.id}`}
                        disabled={!m.online || cleanupBusyId === m.id}
                        value={m.workspaceCleanup ?? "24h"}
                        options={CLEANUP_CHOICES}
                        onChange={val => void handleCleanupChange(m.id, val)}
                      />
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

            {currentPage === "general" && <GeneralPage />}
            {section === "chat" && <ChatPage />}
            {section === "notifications" && (
              <NotificationsPage source={source} accountKey={accountKey} activeThreadId={activeThreadId} pushEnv={pushEnvOverride} />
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
                      {isDemo ? "演示模式无持久密钥" : isDesktopBridge ? "系统钥匙串，或你指定的密钥文件" : "浏览器受保护本地存储"}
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
