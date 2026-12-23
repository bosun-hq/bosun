import React, { useMemo, useState } from "react";
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  Laptop,
  LogOut,
  Palette,
  Server,
  Share,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import {
  detectWebPushEnvironment,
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
import { RuntimeDot, SegmentedControl, StatusDot } from "../components/Primitives.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { usePreferences } from "../state/preferences.tsx";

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
  machine,
  onBack,
  onSetCleanup,
}: {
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
  subpage,
  onNavigate,
  onSwitchToSignIn,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  subpage: SettingsSubpage;
  onNavigate: (next: SettingsSubpage) => void;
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
    relayUrl,
    setRelayUrl,
  } = usePreferences();

  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const [relayDraft, setRelayDraft] = useState(relayUrl);

  const machines = source.machines();
  const devices = source.devices();
  const activeDevices = devices.filter(d => d.revokedAt === undefined);
  const removedDevices = devices.filter(d => d.revokedAt !== undefined);
  const pushEnv = useMemo(() => pushEnvOverride ?? detectWebPushEnvironment(), [pushEnvOverride]);

  if (subpage.kind === "machine") {
    const machine = machines.find(m => m.id === subpage.machineId);
    return (
      <MachineScreen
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

    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="settings-notifications-page">
        <header className="top-header" style={{ paddingLeft: 6 }}>
          <button type="button" className="btn--icon" aria-label="返回设置" onClick={() => onNavigate({ kind: "root" })}>
            <ArrowLeft size={20} strokeWidth={1.8} />
          </button>
          <h1 className="top-header__title">通知与推送</h1>
        </header>

        <div className="scroll-body" style={{ padding: "16px 16px 32px" }}>
          <div style={{ maxWidth: 680, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
            {pushEnv.needsIosHomeScreenInstall && (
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
                <div>
                  <div style={{ fontSize: 14.5, fontWeight: 500, color: "var(--title)" }}>Web Push 审批推送</div>
                  <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                    仅发送固定泛型提醒，推送服务器无法读取任何对话或命令明文
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pushEnabled}
                  data-testid="web-push-toggle"
                  className={pushEnabled ? "btn btn--primary btn--sm" : "btn btn--secondary btn--sm"}
                  onClick={() => void handleTogglePush()}
                >
                  {pushEnabled ? "已开启" : "开启"}
                </button>
              </div>
              <div className="settings-row">
                <span style={{ color: "var(--title)" }}>浏览器通知权限</span>
                <span style={{ color: "var(--description)", fontSize: 13 }}>
                  {pushEnv.permission === "granted"
                    ? "已允许"
                    : pushEnv.permission === "denied"
                      ? "已拒绝"
                      : pushEnv.permission === "default"
                        ? "未询问"
                        : "当前环境不支持"}
                </span>
              </div>
            </div>

            {pushStatus && (
              <div style={{ fontSize: 13, color: "var(--subtitle)", padding: "0 4px" }}>{pushStatus}</div>
            )}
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
                        <div style={{ fontSize: 15, fontWeight: 600, color: "var(--title)" }}>{machine.name}</div>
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
                  <span>{pushEnabled ? "已开启" : "未开启"}</span>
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
