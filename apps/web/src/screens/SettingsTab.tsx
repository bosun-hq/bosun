import React, { useMemo, useState } from "react";
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  Laptop,
  LogOut,
  Palette,
  Plus,
  RefreshCw,
  Server,
  Share,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import {
  detectWebPushEnvironment,
  runtimeMeta,
  visibleMachineRuntimes,
  type BosunDataSource,
  type Machine,
  type SendKeyPreference,
  type ThemePreference,
  type ThreadId,
  type UsageChartStyle,
  type WorkspaceCleanupAfter,
} from "@bosun/client-core";
import { RuntimeDot, SegmentedControl, StatusDot } from "../components/Primitives.tsx";
import { MachinePermissions } from "../components/MachinePermissions.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { useWebPush } from "../state/useWebPush.ts";

export type SettingsSubpage =
  | { kind: "root" }
  | { kind: "account" }
  | { kind: "machine"; machineId: string }
  | { kind: "notifications" }
  | { kind: "appearance" };

const CLEANUP_CHOICES: readonly { id: WorkspaceCleanupAfter; label: string }[] = [
  { id: "off", label: "关闭" },
  { id: "1h", label: "1 小时后" },
  { id: "2h", label: "2 小时后" },
  { id: "6h", label: "6 小时后" },
  { id: "24h", label: "24 小时后" },
];

const CHART_STYLE_LABELS: Record<UsageChartStyle, string> = {
  swimlanes: "多 Agent 泳道",
  stacked: "交互堆叠细柱",
  cumulative_matrix: "累计与活跃矩阵",
};

const THEME_LABELS: Record<ThemePreference, string> = {
  light: "浅色",
  dark: "深色",
  system: "跟随系统",
};

/**
 * Strictly follows `bosun-uxui/06-mobile.md`:
 * - `可用运行时` section ONLY renders enabled + logged-in + healthy runtimes in READ-ONLY rows
 *   (no switches, no login buttons, no usage-source forms!).
 * - Footnote strictly says: 「运行时启停与用量来源请在该电脑的桌面端设置中管理。」
 */
export function MachineScreen({
  source,
  machine,
  onBack,
  onSetCleanup,
}: {
  source: BosunDataSource;
  machine: Machine | undefined;
  onBack: () => void;
  onSetCleanup: (machineId: string, after: WorkspaceCleanupAfter) => Promise<void>;
}) {
  const [cleanupSheetOpen, setCleanupSheetOpen] = useState(false);
  const runtimes = useMemo(() => visibleMachineRuntimes(machine), [machine]);

  if (!machine) {
    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
        <header className="top-header" style={{ paddingLeft: 6 }}>
          <button type="button" className="btn--icon" aria-label="返回设置" onClick={onBack}>
            <ArrowLeft size={20} strokeWidth={1.8} />
          </button>
          <h1 className="top-header__title">机器详情</h1>
        </header>
        <div style={{ padding: 24, color: "var(--description)" }}>这台机器已不在列表中。</div>
      </div>
    );
  }

  const cleanupLabel =
    CLEANUP_CHOICES.find(c => c.id === (machine.workspaceCleanup ?? "24h"))?.label ?? "24 小时后";

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="machine-screen">
      <header className="top-header" style={{ paddingLeft: 6 }}>
        <button type="button" className="btn--icon" aria-label="返回设置" onClick={onBack}>
          <ArrowLeft size={20} strokeWidth={1.8} />
        </button>
        <div style={{ minWidth: 0 }}>
          <h1 className="top-header__title truncate">{machine.name}</h1>
          <div className="top-header__sub">
            {machine.isLocal ? "本机 · " : ""}
            {machine.os} · {machine.online ? "在线" : "离线"} · {machine.lastSeen}
          </div>
        </div>
      </header>

      <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
        <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
          {/* Read-only enabled & logged-in runtimes */}
          <section data-testid="machine-runtimes-section">
            <div className="section-label">
              <span>运行时</span>
              <span className="tabular">{runtimes.length}</span>
            </div>
            <div className="settings-group">
              {runtimes.length === 0 ? (
                <div style={{ padding: "16px 14px", fontSize: 13.5, color: "var(--description)" }}>
                  暂无已开启且已登录的可用运行时
                </div>
              ) : (
                runtimes.map(rt => {
                  const meta = runtimeMeta(rt.id);
                  const activeWin = rt.limits.find(w => w.remaining !== null || w.limited);
                  const statusText = activeWin
                    ? activeWin.limited
                      ? "已达上限"
                      : `剩余 ${Math.round((activeWin.remaining ?? 0) * 100)}%`
                    : "已就绪";
                  const low = activeWin?.limited || (activeWin?.remaining != null && activeWin.remaining <= 0.15);
                  return (
                    <div
                      key={rt.id}
                      className="settings-row"
                      data-testid={`machine-runtime-row:${rt.id}`}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        <RuntimeDot runtime={meta.label} size={9} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>
                              {meta.label}
                            </span>
                            {rt.version && (
                              <span className="mono tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                                v{rt.version}
                              </span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                            <StatusDot tone={low ? "warning" : "success"} />
                            <span
                              className="tabular"
                              style={{ fontSize: 12.5, color: low ? "var(--warning-fg)" : "var(--description)" }}
                            >
                              {statusText}
                            </span>
                          </div>
                        </div>
                      </div>
                      <span style={{ fontSize: 12, color: "var(--helper)" }}>只读</span>
                    </div>
                  );
                })
              )}
            </div>
            <p style={{ margin: "8px 4px 0", fontSize: 12.5, color: "var(--description)" }}>
              运行时启停与用量来源请在该电脑的桌面端设置中管理。
            </p>
          </section>

          {/* Machine Workspace Settings */}
          <section>
            <div className="section-label">
              <span>工作区设置</span>
            </div>
            <div className="settings-group">
              <button
                type="button"
                className="settings-row"
                data-testid="workspace-cleanup-row"
                onClick={() => setCleanupSheetOpen(true)}
              >
                <span style={{ fontSize: 14.5, color: "var(--title)" }}>自动清理隔离工作区</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--description)" }}>
                  <span>{cleanupLabel}</span>
                  <ChevronRight size={16} strokeWidth={1.8} />
                </span>
              </button>
            </div>
          </section>

          <MachinePermissions source={source} machine={machine} phone />

          {/* Registered Projects */}
          <section>
            <div className="section-label">
              <span>已登记项目</span>
              <span className="tabular">{machine.projects.length}</span>
            </div>
            <div className="settings-group">
              {machine.projects.map(project => (
                <div key={project.id} className="settings-row">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>{project.name}</div>
                    <div className="mono truncate" style={{ fontSize: 12, color: "var(--description)" }}>
                      {project.path || project.branch}
                    </div>
                  </div>
                  {project.branch && (
                    <span className="badge badge--neutral mono">{project.branch}</span>
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <ChoiceSheet
        open={cleanupSheetOpen}
        title="自动清理隔离工作区"
        selected={machine.workspaceCleanup ?? "24h"}
        choices={CLEANUP_CHOICES}
        onSelect={after => void onSetCleanup(machine.id, after)}
        onClose={() => setCleanupSheetOpen(false)}
      />
    </div>
  );
}

export function SettingsTab({
  source,
  accountKey,
  subpage,
  activeThreadId = null,
  onNavigate,
  onSwitchToSignIn,
  onOpenConnectMachine,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  accountKey: string;
  subpage: SettingsSubpage;
  activeThreadId?: ThreadId | null;
  onNavigate: (next: SettingsSubpage) => void;
  onSwitchToSignIn: () => void;
  onOpenConnectMachine?: () => void;
  pushEnvOverride?: ReturnType<typeof detectWebPushEnvironment>;
}) {
  const {
    theme,
    setTheme,
    usageChartStyle,
    setUsageChartStyle,
    sendKey,
    setSendKey,
    relayUrl,
    setRelayUrl,
    notifyShowContentForAccount,
    setNotifyShowContentForAccount,
    mutedThreadsForAccount,
    isThreadMuted,
    toggleThreadMuted,
  } = usePreferences();
  const notifyShowContent = notifyShowContentForAccount(accountKey);

  const [relayDraft, setRelayDraft] = useState(relayUrl);

  const machines = source.machines();
  const threads = source.threads();
  const devices = source.devices();
  const activeDevices = devices.filter(d => d.revokedAt === undefined);
  const removedDevices = devices.filter(d => d.revokedAt !== undefined);
  const push = useWebPush(source, relayUrl, pushEnvOverride);
  const activeThreadForMute = activeThreadId ? threads.find(t => t.id === activeThreadId) ?? null : null;
  const mutedThreadEntries = mutedThreadsForAccount(accountKey).map(id => ({
    id,
    title: threads.find(t => t.id === id)?.title ?? id,
  }));

  if (subpage.kind === "machine") {
    const machine = machines.find(m => m.id === subpage.machineId);
    return (
      <MachineScreen
        source={source}
        machine={machine}
        onBack={() => onNavigate({ kind: "root" })}
        onSetCleanup={(id, after) => source.setWorkspaceCleanup(id, after)}
      />
    );
  }

  if (subpage.kind === "account") {
    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="settings-account-page">
        <header className="top-header" style={{ paddingLeft: 6 }}>
          <button type="button" className="btn--icon" aria-label="返回设置" onClick={() => onNavigate({ kind: "root" })}>
            <ArrowLeft size={20} strokeWidth={1.8} />
          </button>
          <h1 className="top-header__title">账号与设备</h1>
        </header>

        <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
          <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
            <section>
              <div className="section-label"><span>当前会话</span></div>
              <div className="settings-group">
                <div className="settings-row">
                  <span style={{ color: "var(--title)" }}>运行模式</span>
                  <span className="badge badge--neutral">
                    {source.mode === "demo"
                      ? "演示模式（本地模拟）"
                      : source.connection() === "connected"
                        ? "实时中继会话"
                        : "本机工作区"}
                  </span>
                </div>
                <div className="settings-row">
                  <span style={{ color: "var(--title)" }}>账号 ID</span>
                  <span className="mono truncate" style={{ fontSize: 12.5, color: "var(--description)", maxWidth: 200 }}>
                    {source.accountId ?? "—"}
                  </span>
                </div>
                <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
                  <span style={{ fontSize: 13.5, color: "var(--title)" }}>中继地址</span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      type="url"
                      className="field mono"
                      value={relayDraft}
                      onChange={e => setRelayDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => setRelayUrl(relayDraft.trim())}
                    >
                      保存
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section>
              <div className="section-label">
                <span>已授权设备</span>
                <span className="tabular">{activeDevices.length}</span>
              </div>
              <div className="settings-group">
                {activeDevices.map(dev => (
                  <div key={dev.device} className="settings-row" data-testid={`settings-active-device:${dev.device}`}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>{dev.name}</span>
                        {dev.current && <span className="badge badge--info">当前设备</span>}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--description)", marginTop: 2 }}>
                        {dev.platform}
                        {dev.securityCode.length > 0 ? ` · 安全码 ${dev.securityCode.slice(0, 4).join(" ")}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--description)", flexShrink: 0 }}>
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
                  </div>
                ))}
              </div>
            </section>

            {removedDevices.length > 0 && (
              <section>
                <div className="section-label">
                  <span>已移除设备</span>
                  <span className="tabular">{removedDevices.length}</span>
                </div>
                <div className="settings-group">
                  {removedDevices.map(dev => (
                    <div key={dev.device} className="settings-row" data-testid={`settings-removed-device:${dev.device}`}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--helper)" }}>{dev.name}</div>
                        <div className="mono" style={{ fontSize: 11.5, color: "var(--helper)", marginTop: 2 }}>
                          {dev.platform}
                        </div>
                      </div>
                      <span style={{ fontSize: 12, color: "var(--helper)" }}>已移除</span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div
                className="surface-card"
                data-testid="settings-pairing-guidance"
                style={{ padding: 12, fontSize: 12.5, color: "var(--description)", lineHeight: 1.5 }}
              >
                要在其他设备上使用此账号，请在新设备登录同一邮箱并按提示完成授权。
              </div>

              <button
                type="button"
                className="btn btn--danger"
                data-testid="switch-signin-btn"
                onClick={onSwitchToSignIn}
              >
                <LogOut size={16} strokeWidth={1.8} />
                <span>退出登录</span>
              </button>
            </section>

            <section
              className="surface-card"
              style={{ padding: 14, display: "flex", gap: 10, alignItems: "flex-start" }}
            >
              <ShieldCheck size={18} strokeWidth={1.8} style={{ color: "var(--success-fg)", flexShrink: 0, marginTop: 2 }} />
              <div style={{ fontSize: 12.5, color: "var(--description)", lineHeight: 1.55 }}>
                <strong style={{ color: "var(--title)" }}>端到端加密说明：</strong>
                对话内容与操作审批仅在已授权设备间加密传输，中继服务器无法读取明文。浏览器访问受当前部署站点安全边界保护。
              </div>
            </section>
          </div>
        </div>
      </div>
    );
  }

  if (subpage.kind === "notifications") {
    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="settings-notifications-page">
        <header className="top-header" style={{ paddingLeft: 6, justifyContent: "space-between" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <button type="button" className="btn--icon" aria-label="返回设置" onClick={() => onNavigate({ kind: "root" })}>
              <ArrowLeft size={20} strokeWidth={1.8} />
            </button>
            <h1 className="top-header__title">通知与推送</h1>
          </div>
          <button
            type="button"
            data-testid="web-push-refresh"
            className="btn btn--ghost btn--sm"
            style={{ minHeight: 30, padding: "0 10px", fontSize: 12 }}
            disabled={push.checking || push.pending}
            onClick={() => void push.refresh()}
          >
            <RefreshCw size={12} strokeWidth={1.8} />
            <span>{push.checking ? "检查中…" : "刷新"}</span>
          </button>
        </header>

        <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
          <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
            {push.env.needsIosHomeScreenInstall && (
              <div
                data-testid="ios-pwa-guide"
                style={{
                  padding: "12px 14px",
                  borderRadius: 14,
                  background: "var(--info-bg)",
                  border: "1px solid var(--info-border)",
                  color: "var(--info-fg)",
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                }}
              >
                <Share size={17} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ fontSize: 13, lineHeight: 1.5 }}>
                  在 Safari 点击分享 → 添加到主屏幕即可接收审批推送
                </div>
              </div>
            )}

            <div className="settings-group">
              <div className="settings-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>审批通知推送</div>
                  <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                    {!push.transportSupported
                      ? "当前客户端暂不支持开启网页推送"
                      : !push.serverSupported
                        ? "当前服务暂未开启推送通知"
                        : !push.online
                          ? "连接已断开，恢复连接后可修改"
                          : "仅发送固定提醒，不传输任何对话或命令内容"}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={push.enabled}
                  aria-label="审批通知推送"
                  data-testid="web-push-toggle"
                  disabled={
                    push.pending ||
                    !push.transportSupported ||
                    !push.serverSupported ||
                    (!push.online && !push.enabled) ||
                    (source.mode !== "demo" && (!push.env.supported || push.env.permission === "denied"))
                  }
                  className={`bosun-toggle${push.enabled ? " bosun-toggle--on" : ""}`}
                  onClick={() => void push.toggle()}
                >
                  <span className="bosun-toggle__thumb" />
                </button>
              </div>
              <div className="settings-row">
                <span style={{ color: "var(--title)" }}>通知权限</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  {push.env.permission === "default" && push.env.supported && push.transportSupported && source.mode !== "demo" && (
                    <button
                      type="button"
                      data-testid="notify-permission-btn"
                      className="btn btn--secondary btn--sm"
                      style={{ minHeight: 28, padding: "0 10px", fontSize: 12 }}
                      disabled={push.pending}
                      onClick={() => void push.requestPermission()}
                    >
                      允许
                    </button>
                  )}
                  <span data-testid="web-push-permission" style={{ color: "var(--description)", fontSize: 13 }}>
                    {push.env.permission === "granted"
                      ? "已允许"
                      : push.env.permission === "denied"
                        ? "已拒绝"
                        : push.env.permission === "default"
                          ? "未询问"
                          : "当前环境不支持"}
                  </span>
                </div>
              </div>
              <div className="settings-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>窗口内提醒显示内容</div>
                  <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                    仅影响窗口内提醒；推送通知始终不含对话内容
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={notifyShowContent}
                  aria-label="窗口内提醒显示内容"
                  data-testid="notify-content-toggle"
                  className={`bosun-toggle${notifyShowContent ? " bosun-toggle--on" : ""}`}
                  onClick={() => setNotifyShowContentForAccount(accountKey, !notifyShowContent)}
                >
                  <span className="bosun-toggle__thumb" />
                </button>
              </div>
            </div>

            {(push.errorMessage || push.statusMessage) && (
              <div
                data-testid={push.errorMessage ? "web-push-error" : "web-push-status"}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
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
              <section>
                <div className="section-label"><span>静音</span></div>
                <div className="settings-group">
                  {activeThreadForMute && (
                    <div className="settings-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>静音当前对话</div>
                        <div className="truncate" style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                          {activeThreadForMute.title}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={isThreadMuted(accountKey, activeThreadForMute.id)}
                        aria-label={`静音「${activeThreadForMute.title}」`}
                        data-testid="notify-mute-current"
                        className={`bosun-toggle${isThreadMuted(accountKey, activeThreadForMute.id) ? " bosun-toggle--on" : ""}`}
                        onClick={() => toggleThreadMuted(accountKey, activeThreadForMute.id)}
                      >
                        <span className="bosun-toggle__thumb" />
                      </button>
                    </div>
                  )}
                  {mutedThreadEntries.map(entry => (
                    <div key={entry.id} className="settings-row">
                      <span className="truncate" style={{ fontSize: 14, color: "var(--title)" }}>{entry.title}</span>
                      <button
                        type="button"
                        data-testid={`unmute:${entry.id}`}
                        className="btn btn--secondary btn--sm"
                        style={{ minHeight: 30, padding: "0 10px", fontSize: 12.5, flexShrink: 0 }}
                        onClick={() => toggleThreadMuted(accountKey, entry.id)}
                      >
                        取消静音
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <p
              data-testid="notify-lockscreen-note"
              style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55, color: "var(--description)", padding: "0 4px" }}
            >
              锁屏预览与勿扰模式由系统通知设置管理，应用内不提供系统锁屏开关。
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (subpage.kind === "appearance") {
    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="settings-appearance-page">
        <header className="top-header" style={{ paddingLeft: 6 }}>
          <button type="button" className="btn--icon" aria-label="返回设置" onClick={() => onNavigate({ kind: "root" })}>
            <ArrowLeft size={20} strokeWidth={1.8} />
          </button>
          <h1 className="top-header__title">外观与对话</h1>
        </header>

        <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
          <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
            <section>
              <div className="section-label"><span>主题外观</span></div>
              <SegmentedControl<ThemePreference>
                label="主题模式"
                fullWidth
                touch
                testId="theme-segments"
                value={theme}
                onChange={setTheme}
                items={[
                  { id: "light", label: "浅色" },
                  { id: "dark", label: "深色" },
                  { id: "system", label: "跟随系统" },
                ]}
              />
            </section>

            <section>
              <div className="section-label"><span>用量图表样式</span></div>
              <SegmentedControl<UsageChartStyle>
                label="用量图表样式"
                fullWidth
                touch
                testId="chart-style-segments"
                value={usageChartStyle}
                onChange={setUsageChartStyle}
                items={[
                  { id: "swimlanes", label: "多 Agent 泳道" },
                  { id: "stacked", label: "交互堆叠细柱" },
                  { id: "cumulative_matrix", label: "累计与活跃矩阵" },
                ]}
              />
            </section>

            <section>
              <div className="section-label"><span>发送快捷键</span></div>
              <SegmentedControl<SendKeyPreference>
                label="发送键设置"
                fullWidth
                touch
                testId="send-key-segments"
                value={sendKey}
                onChange={setSendKey}
                items={[
                  { id: "enter", label: "Enter 发送" },
                  { id: "mod_enter", label: "Cmd / Ctrl + Enter" },
                ]}
              />
            </section>
          </div>
        </div>
      </div>
    );
  }

  // Settings Root
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="settings-tab">
      <header className="top-header">
        <h1 className="top-header__title">设置</h1>
      </header>

      <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
        <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
          {/* Account Row */}
          <div className="settings-group">
            <button
              type="button"
              className="settings-row"
              data-testid="settings-row-account"
              onClick={() => onNavigate({ kind: "account" })}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 999,
                    background: "var(--fill)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--title)",
                    flexShrink: 0,
                  }}
                >
                  <UserCheck size={18} strokeWidth={1.8} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: "var(--title)" }}>账号与设备</div>
                  <div className="truncate" style={{ fontSize: 12.5, color: "var(--description)" }}>
                    {devices.length} 台设备 · 端到端加密
                  </div>
                </div>
              </div>
              <ChevronRight size={16} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
            </button>
          </div>

          {/* Machines Group */}
          <section>
            <div className="section-label">
              <span>机器</span>
              <span className="tabular">{machines.length}</span>
            </div>
            <div className="settings-group">
              {machines.length === 0 ? (
                <div
                  data-testid="settings-machines-empty-guide"
                  style={{ padding: "14px", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10 }}
                >
                  <div style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>还没有已连接的机器</div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.55, color: "var(--description)" }}>
                    生成单次有效的安装与配对命令，在目标 Linux 或 macOS 机器终端运行并完成验证码核对即可加入。
                  </div>
                  {onOpenConnectMachine && (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      data-testid="settings-connect-machine-btn"
                      onClick={onOpenConnectMachine}
                    >
                      <Plus size={14} strokeWidth={2} />
                      <span>连接机器</span>
                    </button>
                  )}
                </div>
              ) : (
                <>
                {machines.map(machine => {
                  const readyCount = visibleMachineRuntimes(machine).length;
                  return (
                    <button
                      key={machine.id}
                      type="button"
                      className="settings-row"
                      data-testid={`settings-machine:${machine.id}`}
                      onClick={() => onNavigate({ kind: "machine", machineId: machine.id })}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        <div
                          style={{
                            width: 34,
                            height: 34,
                            borderRadius: 10,
                            background: machine.online ? "var(--fill)" : "var(--fill-weak)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            color: "var(--body)",
                            flexShrink: 0,
                          }}
                        >
                          {machine.os === "macOS" ? <Laptop size={17} strokeWidth={1.8} /> : <Server size={17} strokeWidth={1.8} />}
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 15, fontWeight: 600, color: "var(--title)" }}>{machine.name}</span>
                            {machine.isLocal && (
                              <span
                                data-testid={`settings-machine-local:${machine.id}`}
                                style={{
                                  fontSize: 11,
                                  lineHeight: "16px",
                                  padding: "0 5px",
                                  borderRadius: 999,
                                  background: "var(--fill-weak)",
                                  color: "var(--description)",
                                  flexShrink: 0,
                                }}
                              >
                                本机
                              </span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--description)" }}>
                            <StatusDot tone={machine.online ? "success" : "neutral"} />
                            <span>{machine.online ? "在线" : "离线"}</span>
                            <span>·</span>
                            <span className="tabular">{readyCount} 个可用运行时</span>
                          </div>
                        </div>
                      </div>
                      <ChevronRight size={16} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                    </button>
                  );
                })}
                {onOpenConnectMachine && (
                  <button
                    type="button"
                    className="settings-row"
                    data-testid="settings-connect-machine-btn"
                    onClick={onOpenConnectMachine}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 10, color: "var(--title)", fontWeight: 500 }}>
                      <Plus size={16} strokeWidth={1.8} style={{ color: "var(--description)" }} />
                      <span>连接新机器</span>
                    </span>
                    <ChevronRight size={16} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                  </button>
                )}
                </>
              )}
            </div>
          </section>

          {/* Device & Appearance Settings */}
          <section>
            <div className="section-label"><span>本机偏好</span></div>
            <div className="settings-group">
              <button
                type="button"
                className="settings-row"
                data-testid="settings-row-notifications"
                onClick={() => onNavigate({ kind: "notifications" })}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 10, color: "var(--title)" }}>
                  <Bell size={16} strokeWidth={1.8} style={{ color: "var(--description)" }} />
                  <span>通知与推送</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--description)", fontSize: 13 }}>
                  <span>{push.pending ? "处理中…" : push.enabled ? "已开启" : "未开启"}</span>
                  <ChevronRight size={16} strokeWidth={1.8} />
                </span>
              </button>

              <button
                type="button"
                className="settings-row"
                data-testid="settings-row-appearance"
                onClick={() => onNavigate({ kind: "appearance" })}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 10, color: "var(--title)" }}>
                  <Palette size={16} strokeWidth={1.8} style={{ color: "var(--description)" }} />
                  <span>外观与对话</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--description)", fontSize: 13 }}>
                  <span>{THEME_LABELS[theme]} · {CHART_STYLE_LABELS[usageChartStyle]}</span>
                  <ChevronRight size={16} strokeWidth={1.8} />
                </span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
