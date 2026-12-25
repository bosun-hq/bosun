import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  ChevronLeft,
  Copy,
  Cpu,
  ExternalLink,
  Folder,
  Laptop,
  LogOut,
  MessageSquare,
  Monitor,
  Palette,
  PanelLeft,
  Plus,
  RefreshCw,
  Server,
  Share,
  Shield,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import {
  detectWebPushEnvironment,
  PERMISSION_MODE_META,
  isRuntimeSignedIn,
  isUsageAllowed,
  runtimeMeta,
  VISIBLE_RUNTIMES,
  visibleMachineRuntimes,
  type BosunDataSource,
  type Machine,
  type RuntimeId,
  type SendKeyPreference,
  type ThemePreference,
  type ThreadId,
  type UsageChartStyle,
  type WorkspaceCleanupAfter,
} from "@bosun/client-core";
import { LocalMachineError, LocalMachineSteps, useLocalMachineAnswer } from "./LocalMachineModal.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences, type DuringRunPreference } from "../state/preferences.tsx";
import { usePushNotifications } from "../state/useMobilePush.ts";
import { isMacDesktopBridge, handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { ChoiceSelect, SearchInput } from "./FormControls.tsx";
import { MachinePermissions } from "./MachinePermissions.tsx";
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

interface RuntimeSetupGuide {
  signInCommand?: string;
  signInNote?: string;
  installCommand?: string;
  docsUrl?: string;
  missingNote: string;
}

const RUNTIME_SETUP_GUIDANCE: Readonly<Partial<Record<RuntimeId, RuntimeSetupGuide>>> = {
  claude: {
    signInCommand: "claude",
    signInNote: "在终端运行 claude，启动后输入 /login 登录。",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    docsUrl: "https://code.claude.com/docs/en/setup",
    missingNote: "安装 Claude Code CLI 并在终端登录，完成后点击「重新检测」。",
  },
  codex: {
    signInCommand: "codex login",
    signInNote: "在终端运行 codex login（无浏览器机器可用 codex login --device-auth）。",
    installCommand: "npm install -g @openai/codex",
    missingNote: "安装 Codex CLI 并执行 codex login，完成后点击「重新检测」。",
  },
  agy: {
    docsUrl: "https://antigravity.google/docs/cli/install",
    missingNote: "按官方说明安装并登录 Antigravity CLI 后，点击「重新检测」。",
  },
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

interface CopyProps {
  last: boolean;
  copiedKey: string | null;
  onCopy: (key: string, command: string) => void;
}

export function useCopiedCommand() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (key: string, command: string) => {
    void navigator.clipboard?.writeText(command).catch(() => {});
    setCopiedKey(key);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopiedKey(null);
      timer.current = null;
    }, 1800);
  };
  return { copiedKey, copy };
}

/** An installed runtime of a machine, with its state and the way to sign in. */
export function RuntimeRow({
  machine,
  rt,
  last,
  copiedKey,
  onCopy,
  onToggle,
  toggleDisabled,
}: {
  machine: Machine;
  rt: Machine["runtimes"][number];
  onToggle?: (enabled: boolean) => void;
  toggleDisabled?: boolean;
} & CopyProps) {
  const meta = runtimeMeta(rt.id);
  const disabled = machine.disabledRuntimes?.includes(rt.id) ?? false;
  const blocked = machine.blockedRuntimes?.includes(rt.id) ?? false;
  const ready = !disabled && !blocked && isRuntimeSignedIn(rt) && rt.healthy !== false;
  const guide = RUNTIME_SETUP_GUIDANCE[rt.id];
  const needsLogin = !disabled && !blocked && !isRuntimeSignedIn(rt);
  const statusLabel = blocked
    ? "已受限"
    : disabled
      ? "已停用"
      : !isRuntimeSignedIn(rt)
        ? rt.login === "unknown" ? "登录状态未知" : "未登录"
        : rt.healthy === false
          ? "状态异常"
          : "已就绪";
  const copyId = `signin:${rt.id}`;
  return (
    <div data-testid={`settings-runtime-row:${rt.id}`}>
      <SettingRow
        label={meta.label}
        detail={[
          rt.version ? `v${rt.version}` : null,
          rt.models?.length ? `${rt.models.length} 个模型` : null,
          needsLogin && guide?.signInNote ? guide.signInNote : null,
        ]
          .filter(Boolean)
          .join(" · ")}
        last={last}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          {needsLogin && guide?.signInCommand && (
            <button
              type="button"
              data-testid={`runtime-copy-signin:${rt.id}`}
              className="btn btn--secondary btn--sm"
              style={{ minHeight: 28, padding: "0 8px", fontSize: 12 }}
              onClick={() => onCopy(copyId, guide.signInCommand!)}
            >
              {copiedKey === copyId ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.8} />}
              <span className="mono">{copiedKey === copyId ? "已复制" : guide.signInCommand}</span>
            </button>
          )}
          <RuntimeLogo runtime={meta.label} size={16} />
          <StatusDot tone={ready ? "success" : needsLogin ? "warning" : "neutral"} />
          <span
            style={{
              fontSize: 12.5,
              color: ready ? "var(--subtitle)" : "var(--description)",
            }}
          >
            {statusLabel}
          </span>
          {onToggle && (
            <SettingToggle
              testId={`runtime-enabled:${rt.id}`}
              label={`使用 ${meta.label}`}
              checked={!disabled && !blocked}
              disabled={Boolean(toggleDisabled) || blocked}
              onToggle={() => onToggle(disabled)}
            />
          )}
        </div>
      </SettingRow>
    </div>
  );
}

export function MissingRuntimeRow({ id, last, copiedKey, onCopy }: { id: RuntimeId } & CopyProps) {
  const meta = runtimeMeta(id);
  const guide = RUNTIME_SETUP_GUIDANCE[meta.id];
  const copyId = `install:${meta.id}`;
  return (
    <div data-testid={`settings-runtime-missing:${meta.id}`}>
      <SettingRow
        label={meta.label}
        detail={guide?.missingNote ?? "在终端安装并登录该运行时 CLI 后点击「重新检测」。"}
        last={last}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          {guide?.installCommand && (
            <button
              type="button"
              data-testid={`runtime-copy-install:${meta.id}`}
              className="btn btn--secondary btn--sm"
              style={{ minHeight: 28, padding: "0 8px", fontSize: 12 }}
              onClick={() => onCopy(copyId, guide.installCommand!)}
            >
              {copiedKey === copyId ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.8} />}
              <span>{copiedKey === copyId ? "已复制安装命令" : "复制安装命令"}</span>
            </button>
          )}
          {guide?.docsUrl && (
            <a
              href={guide.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`runtime-docs:${meta.id}`}
              className="btn btn--ghost btn--sm"
              style={{ minHeight: 28, padding: "0 8px", fontSize: 12, textDecoration: "none" }}
            >
              <span>安装说明</span>
              <ExternalLink size={12} strokeWidth={1.8} />
            </a>
          )}
        </div>
      </SettingRow>
    </div>
  );
}

/** A machine with its state and its runtimes. For this computer it is also the place to connect it. */
function MachineCard({
  source,
  machine,
  isThisComputer,
  onRecheck,
  recheck,
  copiedKey,
  onCopy,
}: {
  source: BosunDataSource;
  machine: Machine | undefined;
  isThisComputer: boolean;
  onRecheck: (machineId: string) => void;
  recheck: { busy: boolean; error: string | null };
} & Omit<CopyProps, "last">) {
  const { busy, error, answer } = useLocalMachineAnswer(allow => source.answerLocalMachineOffer!(allow));
  const local = isThisComputer ? source.localMachine?.() ?? null : null;
  const canConnect = isThisComputer && Boolean(source.localMachineOffer?.() && source.answerLocalMachineOffer);
  const connecting = isThisComputer && (busy === true || local?.step !== undefined);
  const platform = machine?.os ?? (local?.platform === "macos" ? "macOS" : local?.platform === "linux" ? "Linux" : local?.platform);
  const stopped = canConnect && machine !== undefined;
  const state = connecting
    ? "正在接入"
    : stopped
      ? "后台服务没有运行"
      : machine
        ? machine.online ? "在线" : "离线"
        : canConnect ? "还没有接入" : "正在等它上线";
  const runtimes = machine && !connecting && !stopped ? machine : undefined;
  const missing = runtimes ? VISIBLE_RUNTIMES.filter(meta => !runtimes.runtimes.some(rt => rt.id === meta.id)) : [];

  return (
    <section className="surface-card bosun-machine-card" data-testid={isThisComputer ? "settings-local-machine-card" : "settings-machine-card"}>
      <div className="bosun-machine-card__head">
        <span className="bosun-machine-card__icon" aria-hidden="true">
          {platform === "Linux" ? <Server size={18} strokeWidth={1.8} /> : <Laptop size={18} strokeWidth={1.8} />}
        </span>
        <div className="bosun-machine-card__info">
          <div className="bosun-machine-card__name">
            <h2>{machine?.name || local?.name || "这台电脑"}</h2>
            {isThisComputer && (
              <span className="badge badge--neutral" data-testid="settings-local-machine-tag">
                本机
              </span>
            )}
          </div>
          <div className="bosun-machine-card__state">
            {platform && <span>{platform}</span>}
            {platform && <span aria-hidden="true">·</span>}
            {!connecting && <StatusDot tone={runtimes?.online ? "success" : "neutral"} />}
            <span role="status">{state}</span>
            {runtimes && !runtimes.online && <span>· {runtimes.lastSeen}</span>}
          </div>
        </div>
        {canConnect && !connecting && (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            data-testid="settings-local-machine-btn"
            disabled={busy !== null}
            onClick={() => void answer(true)}
          >
            {error ? "重试" : stopped ? "启动" : "接入"}
          </button>
        )}
        {runtimes && source.refreshRuntimes && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="settings-machine-recheck"
            style={{ minHeight: 28, padding: "0 8px", fontSize: 12 }}
            disabled={recheck.busy || !runtimes.online}
            onClick={() => onRecheck(runtimes.id)}
          >
            <RefreshCw size={12} strokeWidth={1.8} />
            <span>{recheck.busy ? "检测中…" : "重新检测"}</span>
          </button>
        )}
      </div>

      {canConnect && !connecting && !error && (
        <p className="bosun-machine-card__note">
          {stopped
            ? "启动后，你的设备就能继续让智能体在这里工作。"
            : "接入后，智能体就能在这台电脑上工作，你的其他设备也能给它派任务。Bosun 会安装一个后台服务，退出应用后仍会运行。接入后还会读取本机智能体的用量。"}
        </p>
      )}
      {connecting && <LocalMachineSteps step={local?.step} />}
      {error && canConnect && !connecting && <LocalMachineError text={error} />}

      {runtimes && (
        <div className="bosun-machine-card__runtimes">
          {recheck.error && <LocalMachineError text={recheck.error} />}
          {runtimes.runtimes.map((rt, idx) => (
            <RuntimeRow
              key={rt.id}
              machine={runtimes}
              rt={rt}
              last={missing.length === 0 && idx === runtimes.runtimes.length - 1}
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
          ))}
          {missing.map((meta, idx) => (
            <MissingRuntimeRow
              key={meta.id}
              id={meta.id}
              last={idx === missing.length - 1}
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function SettingToggle({
  testId,
  label,
  checked,
  disabled = false,
  onToggle,
}: {
  testId: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      className={`bosun-toggle${checked ? " bosun-toggle--on" : ""}`}
      onClick={onToggle}
    >
      <span className="bosun-toggle__thumb" />
    </button>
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
  accountKey,
  initialSection = "chat",
  initialMachineId,
  activeThreadId = null,
  onClose,
  onOpenUsage,
  onSwitchToSignIn,
  onOpenConnectMachine,
  accountApproval,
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
  /** A sign-in that waits for another device: its state, and the dialog that carries on. */
  accountApproval?: { summary: string; onOpen: () => void };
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
    notifyShowContentForAccount,
    setNotifyShowContentForAccount,
    mutedThreadsForAccount,
    isThreadMuted,
    toggleThreadMuted,
  } = usePreferences();
  const notifyShowContent = notifyShowContentForAccount(accountKey);

  const machines = source.machines();
  const threads = source.threads();
  const devices = source.devices();
  const activeDevices = devices.filter(d => d.revokedAt === undefined);
  const removedDevices = devices.filter(d => d.revokedAt !== undefined);
  const push = usePushNotifications(source, relayUrl, pushEnvOverride);
  const macInset = isMacDesktopBridge();

  const [section, setSection] = useState<DesktopSettingsSection>(initialSection);
  const [selectedMachineId, setSelectedMachineId] = useState<string>(initialMachineId ?? "");
  const [navOpen, setNavOpen] = useState(true);
  const [search, setSearch] = useState("");
  const [relayDraft, setRelayDraft] = useState(relayUrl);
  const [relaySavedNote, setRelaySavedNote] = useState(false);
  const [cleanupBusyId, setCleanupBusyId] = useState<string | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [refreshingRuntimes, setRefreshingRuntimes] = useState(false);
  const [refreshRuntimesError, setRefreshRuntimesError] = useState<string | null>(null);
  const { copiedKey, copy: handleCopyCommand } = useCopiedCommand();
  const [switchingRuntime, setSwitchingRuntime] = useState(false);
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
    setRefreshRuntimesError(null);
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
    (selectedMachineId ? machines.find(m => m.id === selectedMachineId) : undefined) ??
    machines.find(m => m.isLocal && m.online) ??
    machines.find(m => m.isLocal) ??
    machines[0];
  // This computer comes first while it can still be connected, whichever machine is open below it.
  const thisComputer = machines.find(m => m.isLocal);
  const localPending = Boolean(source.answerLocalMachineOffer && source.localMachineOffer?.()) || Boolean(source.localMachine?.()?.step);
  const machineCards = [
    ...(localPending || (activeMachine && activeMachine === thisComputer) ? [{ machine: thisComputer, isThisComputer: true }] : []),
    ...(activeMachine && activeMachine !== thisComputer ? [{ machine: activeMachine, isThisComputer: false }] : []),
  ];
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

  const handleRefreshRuntimes = async (machineId: string) => {
    if (!source.refreshRuntimes || refreshingRuntimes) return;
    setRefreshingRuntimes(true);
    setRefreshRuntimesError(null);
    try {
      await source.refreshRuntimes(machineId);
    } catch {
      setRefreshRuntimesError("重新检测失败，请确认机器在线后重试。");
    } finally {
      setRefreshingRuntimes(false);
    }
  };

  const saveRuntimeSetting = async (save: () => Promise<void>) => {
    setSwitchingRuntime(true);
    setRefreshRuntimesError(null);
    try {
      await save();
    } catch {
      setRefreshRuntimesError("没能保存开关，请确认机器在线后重试。");
    } finally {
      setSwitchingRuntime(false);
    }
  };

  const activeThreadForMute = activeThreadId ? threads.find(t => t.id === activeThreadId) ?? null : null;
  const mutedThreadEntries = mutedThreadsForAccount(accountKey).map(id => ({
    id,
    title: threads.find(t => t.id === id)?.title ?? id,
  }));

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
  const localUse = isDesktopBridge && !isDemo && !source.accountId;
  // The desktop app connects by itself. The address saved for the web page never reaches it.
  const ownServer = isDesktopBridge && !isDemo ? source.relayUrl : undefined;
  const accountInitial = (source.accountId ?? "B").slice(0, 1).toUpperCase();
  const runtimeModeLabel = isDemo
    ? "演示模式（本地模拟）"
    : localUse
      ? "只在本机使用"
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
                ⌘F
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
            <div className="bosun-settings-page-head">
              <div className="bosun-settings-page-head__row">
                <h1 className="bosun-settings-page-title">{pageTitle}</h1>
                {currentPage === "machines" && onOpenConnectMachine && (
                  <button
                    type="button"
                    data-testid="settings-connect-machine-btn"
                    className={`btn btn--${localPending ? "secondary" : "primary"} btn--sm`}
                    style={{ minHeight: 30, padding: "0 12px", fontSize: 12.5 }}
                    onClick={onOpenConnectMachine}
                  >
                    <Plus size={14} strokeWidth={2} />
                    <span>{source.localMachine?.() || thisComputer ? "连接其他机器" : "连接机器"}</span>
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
            </div>

            {/* ---- 1. 账号与设备 ---- */}
            {currentPage === "account" && (
              <div data-testid="settings-account-page" className="bosun-settings-body">
                {accountApproval && (
                  <SettingSection title="等待批准">
                    <SettingRow label="其他设备的会话" detail={accountApproval.summary} last>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        style={{ minHeight: 34 }}
                        data-testid="settings-account-approval"
                        onClick={accountApproval.onOpen}
                      >
                        继续
                      </button>
                    </SettingRow>
                  </SettingSection>
                )}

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
                        : ownServer
                          ? localUse ? "登录时可以在登录页更换服务器。" : "要换服务器，请先退出登录，再在登录页填写新地址。"
                          : "修改后将在下次重新连接时生效。"
                    }
                    last
                  >
                    {ownServer ? (
                      <span className="mono" data-testid="settings-server-address" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                        {ownServer}
                      </span>
                    ) : (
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
                    )}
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
                          dev.addedAt > 0 ? `${new Date(dev.addedAt).toLocaleDateString("zh-CN")} 添加` : null,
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
                    label={isDemo ? "切换到实时中继登录" : localUse ? "登录账号" : "退出当前账号"}
                    detail={localUse ? "登录后可以看到其他设备的会话。本机的会话只留在这台电脑上，不会同步。" : "切换登录不会删除远端机器上的工作区文件。"}
                    last
                  >
                    <button
                      type="button"
                      className={`btn ${localUse ? "btn--secondary" : "btn--danger"} btn--sm`}
                      style={{ minHeight: 34 }}
                      data-testid="switch-signin-btn"
                      onClick={onSwitchToSignIn}
                    >
                      {!localUse && <LogOut size={14} strokeWidth={1.8} />}
                      <span>{isDemo ? "切换到实时中继登录" : localUse ? "登录" : "退出登录"}</span>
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
                  <>
                    <SettingSection
                      title="已检测运行时"
                      action={
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                          <span className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                            {visibleMachineRuntimes(activeMachine).length} 个已就绪
                          </span>
                          {source.refreshRuntimes && (
                            <button
                              type="button"
                              data-testid="settings-refresh-runtimes"
                              className="btn btn--ghost btn--sm"
                              style={{ minHeight: 28, padding: "0 8px", fontSize: 12 }}
                              disabled={refreshingRuntimes || !activeMachine.online}
                              onClick={() => void handleRefreshRuntimes(activeMachine.id)}
                            >
                              <RefreshCw size={12} strokeWidth={1.8} />
                              <span>{refreshingRuntimes ? "检测中…" : "重新检测"}</span>
                            </button>
                          )}
                        </div>
                      }
                    >
                      {refreshRuntimesError && (
                        <div
                          role="alert"
                          data-testid="settings-refresh-runtimes-error"
                          style={{ fontSize: 12.5, color: "var(--danger)", padding: "4px 0 8px" }}
                        >
                          {refreshRuntimesError}
                        </div>
                      )}
                      {activeMachine.runtimes.length === 0 ? (
                        <div
                          data-testid="settings-runtimes-none-detected"
                          style={{ fontSize: 13, color: "var(--description)", padding: "8px 0" }}
                        >
                          该机器暂未检测到已安装的智能体 CLI，可按下方指引安装并登录，完成后点击「重新检测」。
                        </div>
                      ) : (
                        activeMachine.runtimes.map((rt, idx) => (
                          <RuntimeRow
                            key={rt.id}
                            machine={activeMachine}
                            rt={rt}
                            last={idx === activeMachine.runtimes.length - 1}
                            copiedKey={copiedKey}
                            onCopy={handleCopyCommand}
                            {...(source.setRuntimeEnabled
                              ? {
                                  onToggle: (enabled: boolean) => void saveRuntimeSetting(() => source.setRuntimeEnabled!(activeMachine.id, rt.id, enabled)),
                                  toggleDisabled: switchingRuntime || !activeMachine.online,
                                }
                              : {})}
                          />
                        ))
                      )}
                    </SettingSection>

                    {source.allowUsage && activeMachine.usageConsent && activeMachine.runtimes.length > 0 && (
                      <SettingSection title="用量与额度">
                        <p style={{ margin: "0 0 4px", fontSize: 12.5, lineHeight: 1.5, color: "var(--description)" }}>
                          默认读取这台机器上的会话记录和登录账号，用来显示额度、费用和 token。可以按运行时关闭。
                        </p>
                        {activeMachine.runtimes.map((rt, idx) => {
                          const { label } = runtimeMeta(rt.id);
                          const allowed = isUsageAllowed(activeMachine, rt.id);
                          return (
                            <SettingRow key={rt.id} label={label} last={idx === activeMachine.runtimes.length - 1}>
                              <SettingToggle
                                testId={`usage-allowed:${rt.id}`}
                                label={`读取 ${label} 的用量`}
                                checked={allowed}
                                disabled={switchingRuntime || !activeMachine.online}
                                onToggle={() => void saveRuntimeSetting(() => source.allowUsage!(activeMachine.id, [rt.id], !allowed))}
                              />
                            </SettingRow>
                          );
                        })}
                      </SettingSection>
                    )}

                    {(() => {
                      const missingProviders = VISIBLE_RUNTIMES.filter(
                        meta => !activeMachine.runtimes.some(rt => rt.id === meta.id),
                      );
                      if (missingProviders.length === 0) return null;
                      return (
                        <SettingSection title={`未安装 (${missingProviders.length})`}>
                          {missingProviders.map((meta, idx) => (
                            <MissingRuntimeRow
                              key={meta.id}
                              id={meta.id}
                              last={idx === missingProviders.length - 1}
                              copiedKey={copiedKey}
                              onCopy={handleCopyCommand}
                            />
                          ))}
                        </SettingSection>
                      );
                    })()}

                    <p style={{ margin: "4px 0 0", fontSize: 12, lineHeight: 1.5, color: "var(--description)" }}>
                      智能体使用你自己的订阅或 API 密钥，凭据只由运行时保存在它所在的机器上；Bosun 不代理、不保存、也不转售模型访问。
                    </p>
                  </>
                )}
              </div>
            )}

            {/* ---- 3. 机器与服务 (`MachinePage.tsx`) ---- */}
            {currentPage === "machines" && (
              <div data-testid="settings-machine-page" className="bosun-settings-body">
                {machineCards.map(card => (
                  <MachineCard
                    key={card.isThisComputer ? "this-computer" : card.machine?.id}
                    source={source}
                    machine={card.machine}
                    isThisComputer={card.isThisComputer}
                    onRecheck={id => void handleRefreshRuntimes(id)}
                    recheck={{ busy: refreshingRuntimes, error: refreshRuntimesError }}
                    copiedKey={copiedKey}
                    onCopy={handleCopyCommand}
                  />
                ))}
                {machineCards.length === 0 && (
                  <div data-testid="settings-machines-empty-guide" className="surface-card bosun-machine-card">
                    <div className="bosun-setting-row__label">还没有连接机器</div>
                    <p className="bosun-machine-card__note" style={{ marginTop: 4 }}>
                      智能体在你自己的 Mac 或 Linux 机器上工作。点右上角的“连接机器”，按提示在那台机器上运行一条命令即可。
                    </p>
                  </div>
                )}
                {activeMachine && (
                  <>
                    <SettingSection title="工作区与权限">
                      <SettingRow
                        label="自动清理隔离工作区"
                        detail="自动清理已完成线程留下的隔离工作树。"
                      >
                        <ChoiceSelect<WorkspaceCleanupAfter>
                          ariaLabel="自动清理隔离工作区"
                          testId="settings-workspace-cleanup"
                          disabled={!activeMachine.online || cleanupBusyId === activeMachine.id}
                          value={activeMachine.workspaceCleanup ?? "24h"}
                          options={CLEANUP_CHOICES}
                          onChange={val => void handleCleanupChange(activeMachine.id, val)}
                        />
                      </SettingRow>
                      {cleanupError && (
                        <div style={{ fontSize: 12.5, color: "var(--danger)", padding: "6px 0" }}>
                          {cleanupError}
                        </div>
                      )}
                      <SettingRow label="权限上限" last>
                        <span style={{ fontSize: 13, color: "var(--subtitle)" }}>
                          {activeMachine.permissionCap
                            ? PERMISSION_MODE_META[activeMachine.permissionCap].label
                            : "完全放行（默认）"}
                        </span>
                      </SettingRow>
                    </SettingSection>

                    <MachinePermissions source={source} machine={activeMachine} />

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
                    审批规则和 MCP 工具权限在各台机器上设置，这里还不能改。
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
                {push.env.needsIosHomeScreenInstall && (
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

                <SettingSection
                  title="通知"
                  action={
                    <button
                      type="button"
                      data-testid="web-push-refresh"
                      className="btn btn--ghost btn--sm"
                      style={{ minHeight: 28, padding: "0 8px", fontSize: 12 }}
                      disabled={push.checking || push.pending}
                      onClick={() => void push.refresh()}
                    >
                      <RefreshCw size={12} strokeWidth={1.8} />
                      <span>{push.checking ? "检查中…" : "刷新状态"}</span>
                    </button>
                  }
                >
                  <SettingRow
                    label="审批通知推送"
                    detail={
                      !push.transportSupported
                        ? "当前桌面客户端由系统通知负责提醒，无需单独开启网页推送。"
                        : !push.serverSupported
                          ? "当前服务暂未开启推送通知。"
                          : !push.online
                            ? "连接已断开，恢复连接后可修改推送设置。"
                            : push.env.permission === "denied"
                              ? "通知权限已被拒绝；请在系统或浏览器设置中允许后点击刷新。"
                              : push.env.permission === "default" && source.mode !== "demo"
                                ? "尚未允许系统通知；开启时将请求通知权限。仅发送固定提醒，不含对话或命令内容。"
                                : "仅发送固定提醒，推送服务无法读取任何对话或命令内容。"
                    }
                  >
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                      {push.env.permission === "default" && push.env.supported && push.transportSupported && source.mode !== "demo" && (
                        <button
                          type="button"
                          data-testid="notify-permission-btn"
                          className="btn btn--secondary btn--sm"
                          style={{ minHeight: 30, padding: "0 10px", fontSize: 12.5 }}
                          disabled={push.pending}
                          onClick={() => void push.requestPermission()}
                        >
                          允许系统通知
                        </button>
                      )}
                      <SettingToggle
                        testId="web-push-toggle"
                        label="审批通知推送"
                        checked={push.enabled}
                        disabled={
                          push.pending ||
                          !push.transportSupported ||
                          !push.serverSupported ||
                          (!push.online && !push.enabled) ||
                          (source.mode !== "demo" && (!push.env.supported || push.env.permission === "denied"))
                        }
                        onToggle={() => void push.toggle()}
                      />
                    </div>
                  </SettingRow>

                  <SettingRow
                    label="通知权限"
                    {...(push.env.permission === "denied"
                      ? { detail: "已在浏览器或系统设置中拦截通知；修改后点击「刷新状态」。" }
                      : {})}
                  >
                    <span data-testid="web-push-permission" style={{ fontSize: 13, color: "var(--subtitle)" }}>
                      {push.env.permission === "granted"
                        ? "已允许"
                        : push.env.permission === "denied"
                          ? "已拒绝"
                          : push.env.permission === "default"
                            ? "未询问"
                            : "当前环境不支持"}
                    </span>
                  </SettingRow>

                  <SettingRow
                    label="窗口内提醒显示内容"
                    detail="仅控制本窗口内提醒是否显示摘要；推送通知始终仅发送固定提醒，不传输对话内容。"
                    last
                  >
                    <SettingToggle
                      testId="notify-content-toggle"
                      label="窗口内提醒显示内容"
                      checked={notifyShowContent}
                      onToggle={() => setNotifyShowContentForAccount(accountKey, !notifyShowContent)}
                    />
                  </SettingRow>
                </SettingSection>

                {(push.errorMessage || push.statusMessage) && (
                  <div
                    data-testid={push.errorMessage ? "web-push-error" : "web-push-status"}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "10px 12px",
                      borderRadius: 10,
                      fontSize: 12.5,
                      background: push.errorMessage ? "var(--danger-bg)" : "var(--fill-weak)",
                      border: `1px solid ${push.errorMessage ? "var(--danger-border)" : "var(--hairline)"}`,
                      color: push.errorMessage ? "var(--danger)" : "var(--subtitle)",
                    }}
                  >
                    <span>{push.errorMessage ?? push.statusMessage}</span>
                    {push.failedAction && (
                      <button
                        type="button"
                        data-testid="web-push-retry"
                        className="btn btn--secondary btn--sm"
                        style={{ minHeight: 28, padding: "0 10px", fontSize: 12, flexShrink: 0 }}
                        disabled={push.pending}
                        onClick={() => void push.retry()}
                      >
                        重试
                      </button>
                    )}
                  </div>
                )}

                {(activeThreadForMute || mutedThreadEntries.length > 0) && (
                  <SettingSection title="静音">
                    {activeThreadForMute && (
                      <SettingRow
                        label="静音当前对话"
                        detail={activeThreadForMute.title}
                        last={mutedThreadEntries.length === 0}
                      >
                        <SettingToggle
                          testId="notify-mute-current"
                          label={`静音「${activeThreadForMute.title}」`}
                          checked={isThreadMuted(accountKey, activeThreadForMute.id)}
                          onToggle={() => toggleThreadMuted(accountKey, activeThreadForMute.id)}
                        />
                      </SettingRow>
                    )}
                    {mutedThreadEntries.map((entry, idx) => (
                      <SettingRow
                        key={entry.id}
                        label={entry.title}
                        last={idx === mutedThreadEntries.length - 1}
                      >
                        <button
                          type="button"
                          data-testid={`unmute:${entry.id}`}
                          className="btn btn--secondary btn--sm"
                          style={{ minHeight: 30, padding: "0 10px", fontSize: 12.5 }}
                          onClick={() => toggleThreadMuted(accountKey, entry.id)}
                        >
                          取消静音
                        </button>
                      </SettingRow>
                    ))}
                  </SettingSection>
                )}

                <SettingSection title="锁屏与系统提醒">
                  <p
                    data-testid="notify-lockscreen-note"
                    style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}
                  >
                    锁屏预览与勿扰模式由系统通知设置管理，应用内不提供系统锁屏开关。
                  </p>
                </SettingSection>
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
