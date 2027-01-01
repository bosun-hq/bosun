import React, { useEffect, useRef, useState } from "react";
import { ChevronLeft, PanelLeft, Plus, X } from "lucide-react";
import {
  isReachable,
  preferredMachine,
  detectWebPushEnvironment,
  type BosunDataSource,
  type Machine,
  type ThreadId,
} from "@bosun/client-core";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { DEFAULT_CHAT, usePreferences } from "../state/preferences.tsx";
import { isShortcut, shortcutHint } from "../state/shortcuts.ts";
import { isMacDesktopBridge, handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { ChoiceSelect, SearchInput } from "./FormControls.tsx";
import { AboutPage } from "../settings/AboutPage.tsx";
import { AccountPage } from "../settings/AccountPage.tsx";
import { ImportPage } from "../settings/ImportPage.tsx";
import { PrivacyPage } from "../settings/PrivacyPage.tsx";
import { PublishPage } from "../settings/PublishPage.tsx";
import { StoragePage } from "../settings/StoragePage.tsx";
import { StateDot } from "../settings/parts.tsx";
import { MachinePage } from "../settings/MachinePage.tsx";
import { Button } from "./kit.tsx";
import { SandboxPanel, useSandboxes } from "../settings/CloudMachines.tsx";
import { ChatPage } from "../settings/ChatPage.tsx";
import { GeneralPage } from "../settings/GeneralPage.tsx";
import { NotificationsPage } from "../settings/NotificationsPage.tsx";
import { McpPage } from "../settings/McpPage.tsx";
import { PermissionsPage } from "../settings/PermissionsPage.tsx";
import { ProjectsPage } from "../settings/ProjectsPage.tsx";
import { UsageSourcesPage } from "../settings/UsageSourcesPage.tsx";
import { RuntimesPage } from "../settings/RuntimesPage.tsx";
import { localMachinePending, ThisComputer } from "../settings/ThisComputer.tsx";
import { LoginMethodsPage } from "../settings/LoginMethodsPage.tsx";
import { isLoopbackBrowserOrigin } from "../screens/SignInScreen.tsx";
import { Icon } from "./Icon.tsx";
import { inactiveLabel, oldMachineName, useMachineRoster } from "../state/machine-roster.ts";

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
  | "sandbox"
  | "mcp"
  | "notifications"
  | "storage"
  | "publish"
  | "import"
  | "about";

const NAV_GROUPS = ["账号", "智能体与环境", "应用", "数据与工具"] as const;

interface NavItem {
  id: DesktopSettingsPageId;
  label: string;
  group: number;
  keywords: string;
}

const NAVIGATION: readonly NavItem[] = [
  { id: "account", label: "账号与设备", group: 0, keywords: "登录方式 同步 中继 恢复码 密钥 退出" },
  { id: "runtimes", label: "运行时", group: 1, keywords: "智能体 agent 登录 版本 Claude Code Codex Antigravity Grok DSH DeepSeek Devin" },
  { id: "machines", label: "机器与服务", group: 1, keywords: "本机 bosund 自动清理 工作区 在线 离线" },
  { id: "projects", label: "项目与工作区", group: 1, keywords: "仓库 工作树 branch 清理" },
  { id: "permissions", label: "权限与 MCP", group: 1, keywords: "审批规则 权限上限 自动编辑 严格审批 服务器" },
  { id: "general", label: "通用与外观", group: 2, keywords: "主题 配色 深色 浅色 跟随系统 发送快捷键 快捷键" },
  { id: "chat", label: "对话与通知", group: 2, keywords: "聊天 语音输入 麦克风 听写 排队 插话 通知 Web Push 推送 锁屏" },
  { id: "usage-sources", label: "用量与来源", group: 3, keywords: "用量 图表样式 泳道 堆叠 累计 矩阵 来源" },
  { id: "privacy", label: "隐私、存储与导入", group: 3, keywords: "隐私与加密 端到端加密 中继 存储 S3 附件 发布网站 导入 历史会话 关于 版本" },
];

const PARENT_OF: Partial<Record<DesktopSettingsSection, DesktopSettingsPageId>> = {
  appearance: "general",
  sandbox: "machines",
  mcp: "permissions",
  notifications: "chat",
  storage: "privacy",
  publish: "privacy",
  import: "privacy",
  about: "privacy",
};

const SUB_TABS: Partial<Record<DesktopSettingsPageId, readonly { id: DesktopSettingsSection; label: string }[]>> = {
  machines: [
    { id: "machines", label: "我的设备" },
    { id: "sandbox", label: "Sandbox" },
  ],
  permissions: [
    { id: "permissions", label: "审批规则" },
    { id: "mcp", label: "MCP 服务器" },
  ],
  chat: [
    { id: "chat", label: "对话" },
    { id: "notifications", label: "通知与锁屏" },
  ],
  privacy: [
    { id: "privacy", label: "隐私与加密" },
    { id: "storage", label: "存储" },
    { id: "publish", label: "发布网站" },
    { id: "import", label: "导入" },
    { id: "about", label: "关于" },
  ],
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
  onOpenThread,
  accountHandover,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  accountKey: string;
  initialSection?: DesktopSettingsSection;
  initialMachineId?: string;
  activeThreadId?: ThreadId | null;
  onClose: () => void;
  onOpenUsage: () => void;
  onSwitchToSignIn: () => unknown;
  onOpenConnectMachine?: () => void;
  onOpenThread?: (id: ThreadId) => void;
  /** A sign-in that has not finished: its state, and the dialog about it. */
  accountHandover?: { summary: string; onOpen: () => void };
  pushEnvOverride?: ReturnType<typeof detectWebPushEnvironment>;
}) {
  const { relayUrl, setRelayUrl, setDuringRun, setChat } = usePreferences();

  const roster = useMachineRoster(source);
  const machines = roster.active;
  const macInset = isMacDesktopBridge();

  const [section, setSection] = useState<DesktopSettingsSection>(initialSection);
  const [selectedMachineId, setSelectedMachineId] = useState<string>(initialMachineId ?? "");
  const [navOpen, setNavOpen] = useState(true);
  const [showLoginMethods, setShowLoginMethods] = useState(false);
  const [search, setSearch] = useState("");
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
  const sandboxes = useSandboxes(source, currentPage === "machines");
  const inSandbox = (machine: Machine) => sandboxes?.devices.has(machine.id) ?? false;
  const ownMachines = machines.filter(machine => !inSandbox(machine));
  // A sandbox is set up like any machine, but under its own tab.
  const openSandbox = currentPage === "machines" ? roster.all.find(m => m.id === selectedMachineId && inSandbox(m)) : undefined;
  const sandboxTab = sandboxes !== undefined && (section === "sandbox" || openSandbox !== undefined);
  const activeMachine: Machine | undefined =
    // An old machine has only its own page.
    (selectedMachineId ? (currentPage === "machines" ? roster.all : machines).find(m => m.id === selectedMachineId) : undefined) ??
    preferredMachine(currentPage === "machines" ? ownMachines : machines);
  const loginMethods = currentPage === "account" && showLoginMethods ? source.loginMethods : undefined;
  const thisComputer = roster.all.find(m => m.isLocal);
  const localPending = localMachinePending(source);
  const compact = windowWidth < 768;
  const pageTitle = NAVIGATION.find(item => item.id === currentPage)?.label ?? "设置";
  // 发布网站 is only there where the client can do it.
  const publishes = Boolean(source.websites || source.setWebsiteChoice);
  const subTabs = (SUB_TABS[currentPage] ?? []).filter(tab => tab.id !== "publish" || publishes);
  const tabs = currentPage === "machines" && !sandboxes ? [] : subTabs;

  const q = search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(q);
  const isListed = (item: NavItem) =>
    !q ||
    matches(item.label) ||
    matches(item.keywords) ||
    (item.id === "machines" && (machines.some(m => matches(m.name)) || oldMachines.length > 0));
  const oldMachines = roster.inactive.filter(entry => !q || matches(`${entry.machine.name} 机器 ${inactiveLabel(entry)}`));
  const nothingListed = Boolean(q) && !NAVIGATION.some(isListed);

  const selectNav = (item: NavItem) => {
    const hitTab = q ? SUB_TABS[item.id]?.find(t => matches(t.label) && (t.id !== "publish" || publishes) && t.id !== "sandbox") : undefined;
    setShowLoginMethods(false);
    if (item.id === "machines" && openSandbox) setSelectedMachineId("");
    setSection(hitTab ? hitTab.id : item.id);
  };

  const handleResetChat = () => {
    const { subtaskReplies, toolDisplay, executionLocation, announce, syncDrafts, voiceLanguage } = DEFAULT_CHAT;
    setDuringRun("queue");
    setChat({ subtaskReplies, toolDisplay, executionLocation, announce, syncDrafts, voiceLanguage });
  };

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
                    const filled = current && !(item.id === "machines" && !sandboxTab && Boolean(activeMachine));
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

                        {showMachineSublist && (ownMachines.length > 0 || oldMachines.length > 0) && (
                          <div className="bosun-settings-machine-list">
                            {ownMachines
                              .filter(m => !q || matches(m.name) || matches("机器"))
                              .map(m => {
                                const mActive = currentPage === "machines" && !sandboxTab && activeMachine?.id === m.id;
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
                                    <StateDot on={isReachable(m)} />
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
                            {oldMachines.length > 0 && (
                              <div className="set-old-machines" data-testid="settings-inactive-machines">
                                <h3>已停用 / 已合并</h3>
                                {oldMachines.map(entry => {
                                  const current = currentPage === "machines" && !sandboxTab && activeMachine?.id === entry.machine.id;
                                  return (
                                    <button key={entry.machine.id} type="button" data-testid={`settings-machine:${entry.machine.id}`}
                                      aria-current={current ? "page" : undefined}
                                      className={`bosun-settings-machine-item${current ? " bosun-settings-machine-item--active" : ""}`}
                                      onClick={() => { setSelectedMachineId(entry.machine.id); setSection("machines"); }}>
                                      <span className="truncate">{entry.machine.name}</span>
                                      <small>{inactiveLabel(entry)}</small>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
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

            {currentPage === "machines" && (sandboxTab || activeMachine) && (
              <div className="bosun-breadcrumb" data-testid="settings-machine-crumb">
                <span style={{ fontSize: 14, color: "var(--description)", flexShrink: 0 }}>{openSandbox ? "Sandbox" : "机器"}</span>
                <span style={{ color: "var(--helper)", flexShrink: 0 }}>/</span>
                <span className="truncate" style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>
                  {sandboxTab && !openSandbox ? "Sandbox" : activeMachine?.name}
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
                style={{ minHeight: 28, padding: "0 12px", fontSize: 14 }}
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
            {currentPage === "machines" && !sandboxTab && roster.all.length > 0 && (
              <ChoiceSelect
                ariaLabel="机器"
                testId="settings-machine-select"
                align="start"
                value={activeMachine?.id ?? ""}
                options={[
                  ...ownMachines.map(m => ({ value: m.id, label: m.name })),
                  ...roster.inactive.map(entry => ({ value: entry.machine.id, label: oldMachineName(entry) })),
                ]}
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
                {currentPage === "machines" && !sandboxTab && onOpenConnectMachine && (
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
                    style={{ minHeight: 28, padding: "0 12px", fontSize: 14 }}
                    onClick={onOpenUsage}
                  >
                    查看用量页 →
                  </button>
                )}
              </div>
              {tabs.length > 0 && (
                <DesktopSegGroup<DesktopSettingsSection>
                  label={pageTitle}
                  testId="settings-tab"
                  role="tablist"
                  value={sandboxTab ? "sandbox" : section === "sandbox" ? "machines" : section}
                  options={tabs.map(t => ({
                    id: t.id,
                    label: t.label,
                    testId: `settings-tab:${t.id}`,
                  }))}
                  onChange={next => { if (currentPage === "machines") setSelectedMachineId(""); setSection(next); }}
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
                  unfinishedSignIn={accountHandover}
                />
              ))}

            {currentPage === "runtimes" && (
              <RuntimesPage source={source} machine={activeMachine} onSelectMachine={setSelectedMachineId} onOpenUsage={onOpenUsage} />
            )}

            {/* ---- 3. 机器与服务 (`MachinePage.tsx`) ---- */}
            {sandboxTab && (
              <div data-testid="settings-sandbox-page" className="bosun-settings-body">
                {openSandbox ? <>
                  <div><Button testId="settings-sandbox-back" label="返回 Sandbox" variant="secondary" compact onClick={() => { setSelectedMachineId(""); setSection("sandbox"); }} /></div>
                  <MachinePage source={source} machine={openSandbox} onOpenProjects={() => setSection("projects")} />
                </> : <SandboxPanel source={source} sandboxes={sandboxes} onOpen={setSelectedMachineId} />}
              </div>
            )}
            {currentPage === "machines" && !sandboxTab && (
              <div data-testid="settings-machine-page" className="bosun-settings-body">
                {localPending && <ThisComputer source={source} machine={thisComputer} />}
                {!activeMachine ? !localPending && (
                  <SettingSection title="连接机器">
                    <div
                      data-testid="settings-machines-empty-guide"
                      style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10, padding: "4px 0" }}
                    >
                      <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                        还没有已连接的机器
                      </div>
                      <div style={{ fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
                        智能体在你自己的 Mac 或 Linux 机器上工作。点“连接机器”，按提示在那台机器上运行一条命令即可。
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
                ) : !(localPending && activeMachine === thisComputer) && <MachinePage source={source} machine={activeMachine} onOpenProjects={() => setSection("projects")} />}
              </div>
            )}

            {currentPage === "projects" && (
              <ProjectsPage source={source} machineId={activeMachine?.id} onSelectMachine={setSelectedMachineId} onOpenThread={onOpenThread} />
            )}
            {section === "permissions" && <PermissionsPage source={source} />}
            {section === "mcp" && <McpPage source={source} machineId={activeMachine?.id} onSelectMachine={setSelectedMachineId} />}

            {currentPage === "general" && <GeneralPage />}
            {section === "chat" && <ChatPage source={source} />}
            {section === "notifications" && (
              <NotificationsPage source={source} accountKey={accountKey} activeThreadId={activeThreadId} pushEnv={pushEnvOverride} />
            )}

            {currentPage === "usage-sources" && (
              <UsageSourcesPage source={source} machineId={activeMachine?.id} onSelectMachine={setSelectedMachineId} />
            )}

            {/* ---- 9. 隐私、存储与导入 (`PrivacyPage.tsx` + `AboutPage.tsx`) ---- */}
            {section === "privacy" && <PrivacyPage source={source} relayUrl={relayUrl} />}
            {section === "storage" && <StoragePage port={source.storage} />}
            {section === "publish" && publishes && <PublishPage port={source.websites} source={source} />}
            {section === "import" && <ImportPage source={source} />}
            {section === "about" && <AboutPage source={source} />}
          </div>
        </div>
      </div>
    </div>
  );
}
