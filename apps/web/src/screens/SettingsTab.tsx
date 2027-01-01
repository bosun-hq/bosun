import React, { useState } from "react";
import {
  detectWebPushEnvironment,
  formatS3StorageSummary,
  RUNTIME_CREDENTIAL_STATEMENT,
  runtimeMeta,
  visibleMachineRuntimes,
  type BosunDataSource,
  type Machine,
  type RuntimeId,
  type RuntimeSummary,
  type SendKeyPreference,
  type ThemePreference,
  type ThreadId,
  type UsageChartStyle,
} from "@bosun/client-core";
import { ReplacementQuestion } from "../components/ReplacementQuestion.tsx";
import { Icon } from "../components/Icon.tsx";
import { RestartService } from "../settings/ThisComputer.tsx";
import { ActionButton, Button, ErrorLine, Spinner, Toggle } from "../components/kit.tsx";
import { MachinePermissions } from "../components/MachinePermissions.tsx";
import { RuntimeTile } from "../components/RuntimeLogo.tsx";
import { AccountPage } from "../settings/AccountPage.tsx";
import { UsageLimitSettings } from "../components/UsageLimits.tsx";
import { DRAFT_SYNC_NOTE, SUBTASK_REPLIES, TOOL_DISPLAYS } from "../settings/ChatPage.tsx";
import { PERMISSIONS } from "../settings/NotificationsPage.tsx";
import { LoginMethodsPage } from "../settings/LoginMethodsPage.tsx";
import { CLEANUP_CHOICES, SplitMachine } from "../settings/MachinePage.tsx";
import { ImportPage } from "../settings/ImportPage.tsx";
import { StateDot } from "../settings/parts.tsx";
import { PhoneVoiceGroup } from "../settings/VoiceSettings.tsx";
import { canListen } from "../voice/microphone.ts";
import { useSandboxes } from "../settings/CloudMachines.tsx";
import { PrivacyPage } from "../settings/PrivacyPage.tsx";
import { PhoneStorage } from "../settings/StoragePage.tsx";
import { PhoneUsageAccess, usageAgents } from "../settings/UsageSourcesPage.tsx";
import { Group, PickerRow, ValueRow } from "../settings/phone-kit.tsx";
import { RuntimeDetail, UpdateChecks } from "../settings/RuntimesPage.tsx";
import { usePreferences, type DuringRunPreference } from "../state/preferences.tsx";
import { usePushNotifications } from "../state/useMobilePush.ts";
import { isLoopbackBrowserOrigin } from "./SignInScreen.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";
import "../styles/settings.css";
import "../styles/settings-phone.css";

export type SettingsSubpage =
  | { kind: "root" }
  | { kind: "account" }
  | { kind: "login-methods" }
  | { kind: "machine"; machineId: string }
  | { kind: "runtime"; machineId: string; runtime: RuntimeId }
  | { kind: "notifications" }
  | { kind: "chat" }
  | { kind: "usage-access" | "privacy" | "storage" | "import" };

const MORE_PAGES = [
  { kind: "usage-access", title: "用量权限" },
  { kind: "privacy", title: "隐私与加密" },
  { kind: "storage", title: "存储" },
  { kind: "import", title: "导入" },
] as const;

const CHART_STYLES: readonly { id: UsageChartStyle; label: string }[] = [
  { id: "swimlanes", label: "多智能体泳道" },
  { id: "stacked", label: "交互堆叠细柱" },
  { id: "cumulative_matrix", label: "累计与活跃矩阵" },
];
const THEMES: readonly { id: ThemePreference; label: string }[] = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" },
];
const DURING_RUN: readonly { id: DuringRunPreference; label: string }[] = [
  { id: "steer", label: "插话" },
  { id: "queue", label: "排队" },
];
const SEND_KEYS: readonly { id: SendKeyPreference; label: string }[] = [
  { id: "enter", label: "Enter 发送" },
  { id: "mod_enter", label: "Cmd / Ctrl + Enter" },
];

/** A phone settings page: a bar with the way back, and cards of rows under it. The first page has a large title instead. */
function SettingsPage({ title, back = "设置", testId, onBack, trailing, children }: {
  title: string;
  back?: string;
  testId?: string;
  onBack?: () => void;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-page" data-testid={testId}>
      <header className="settings-page__bar" data-root={!onBack || undefined}>
        {onBack && (
          <button type="button" data-testid="settings-back-btn" aria-label={`返回${back}`} onClick={onBack}>
            <Icon name="chevron-left" size={22} /><span>{back}</span>
          </button>
        )}
        <h1>{title}</h1>
        {onBack && <div>{trailing}</div>}
      </header>
      <div className="scroll-body">
        <div className="settings-page__body">{children}</div>
      </div>
    </div>
  );
}

const LIMIT_WINDOWS: Record<RuntimeSummary["limits"][number]["window"], string> = {
  five_hour: "会话（5 小时）", weekly: "每周", primary: "主窗口", secondary: "次窗口", unknown: "用量",
};
const phoneGlyph = (machine: Machine) => machine.os === "Linux" ? "server" : /book/i.test(machine.name) ? "laptop" : "monitor";
const presence = (machine: Machine) => machine.presenceUnknown ? undefined : machine.online ? "在线" : "离线";
/** What a machine that can be reached is ready to run, or how long it has been away. */
function machineLine(machine: Machine): string {
  const agents = visibleMachineRuntimes(machine).map(rt => runtimeMeta(rt.id).label).join("、");
  if (machine.presenceUnknown) return agents;
  if (machine.online) return ["在线", agents].filter(Boolean).join(" · ");
  const away = /^(\d+ ?(?:分钟|小时|天))前$/.exec(machine.lastSeen.trim())?.[1];
  return away ? `离线 ${away}` : "离线";
}

/**
 * One machine. Its agents are listed to read: turning them on and off belongs to the settings of a computer.
 */
export function MachineScreen({ source, machine, onBack, onOpenRuntime }: {
  source: BosunDataSource;
  machine: Machine | undefined;
  onBack: () => void;
  onOpenRuntime: (runtime: RuntimeId) => void;
}) {
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const { inactiveOf, hide, restore } = useMachineRoster(source);
  if (!machine) {
    return <SettingsPage title="机器" onBack={onBack}><p className="settings-page__missing">这台机器已不在列表中</p></SettingsPage>;
  }
  const runtimes = visibleMachineRuntimes(machine);
  const old = inactiveOf(machine.id);
  return (
    <SettingsPage testId="machine-screen" title={machine.name} onBack={onBack}>
      <div className="settings-machine">
        <span><Icon name={phoneGlyph(machine)} size={32} /></span>
        <h2>{machine.name}</h2>
        <p>
          {!machine.presenceUnknown && <StateDot on={machine.online} />}
          {[machine.isLocal && "本机", presence(machine), machine.lastSeen].filter(Boolean).join(" · ")}
        </p>
      </div>

      {machine.isLocal && !machine.online && !machine.presenceUnknown && <RestartService source={source} />}

      <ReplacementQuestion source={source} about={machine.id} />

      <Group label="可用运行时" testId="machine-runtimes-section" note="运行时启停与用量来源请在该电脑的桌面端设置中管理。">
        {runtimes.map(rt => {
          const { label, experimental } = runtimeMeta(rt.id);
          return (
            <button key={rt.id} type="button" className="settings-row settings-row--icon" data-testid={`machine-runtime-row:${rt.id}`}
              onClick={() => onOpenRuntime(rt.id)}>
              <RuntimeTile runtime={label} size={32} />
              <span className="settings-runtime">
                <b>{label}{experimental && <small>实验性</small>}{rt.version && <code>{rt.version}</code>}</b>
                <span><StateDot on />{runtimeLine(rt)}</span>
              </span>
            </button>
          );
        })}
        {runtimes.length === 0 && <p className="settings-empty">暂无可用运行时</p>}
      </Group>

      <div className="settings-updates"><UpdateChecks key={machine.id} source={source} machine={machine} phone /></div>

      <Group label="工作区">
        <PickerRow testId="workspace-cleanup-row" label="自动清理隔离工作区" value={machine.workspaceCleanup ?? "24h"} disabled={!machine.online}
          choices={CLEANUP_CHOICES.map(({ value, label }) => ({ id: value, label }))}
          onChange={after => {
            setCleanupFailed(false);
            source.setWorkspaceCleanup(machine.id, after).catch(() => setCleanupFailed(true));
          }} />
        {cleanupFailed && <ErrorLine>未能保存，请重试。</ErrorLine>}
      </Group>

      <MachinePermissions source={source} machine={machine} phone />

      {machine.projects.length > 0 && (
        <Group label="已登记项目">
          {machine.projects.map(project => (
            <div key={project.id} className="settings-row">
              <div>
                <div className="settings-row__title">{project.name}</div>
                <div className="settings-row__sub mono truncate">{project.path || project.branch}</div>
              </div>
              {project.branch && <span className="badge badge--neutral mono">{project.branch}</span>}
            </div>
          ))}
        </Group>
      )}

      {old ? (
        <Group label="旧设备状态" testId="mobile-machine-inactive-block">
          <div className="settings-old">
            <p>{old.reason === "superseded"
              ? `已归并至 ${old.by.name}，不再计入机器列表和在线统计。历史对话与用量已保留，账号权限也没有撤销。`
              : old.reason === "left"
              ? "这台电脑已经退出这个账号，历史会话和用量都还在。它重新加入后会恢复显示。"
              : machine.presenceUnknown
                ? "在线状态未知：当前无法确认该设备是否在线；它已停用并隐藏，历史对话与用量已保留。"
                : "此离线设备已停用并隐藏，不计入在线统计或实时额度离线提示；历史对话与用量已保留。"}</p>
            {old.reason === "superseded" && <SplitMachine source={source} old={old} />}
            {old.reason === "retired" && <Button testId="mobile-machine-restore" label="恢复显示" compact onClick={() => restore(machine.id)} />}
          </div>
        </Group>
      ) : !machine.online && !machine.presenceUnknown && (
        <Group label="旧设备管理" testId="mobile-machine-retire-block" note="隐藏后不计入在线统计与实时额度离线提示，历史对话与用量已保留，随时可恢复。">
          <div className="settings-row">
            <div className="settings-row__title">停用此离线设备</div>
            <Button testId="mobile-machine-retire" label="停用并隐藏" compact onClick={() => hide(machine.id)} />
          </div>
        </Group>
      )}
    </SettingsPage>
  );
}

function runtimeLine(rt: RuntimeSummary): string {
  if (rt.apiKeyAuth) return rt.apiKeyHost ? `自定义地址 ${rt.apiKeyHost}` : "API 密钥授权";
  const limit = rt.limits.find(row => row.limited || row.remaining !== null);
  if (!limit) return "就绪";
  return `${LIMIT_WINDOWS[limit.window]} ${limit.limited ? "已达上限" : `剩余 ${Math.round(limit.remaining! * 100)}%`}`;
}

export function SettingsTab({
  source,
  accountKey,
  subpage,
  activeThreadId = null,
  onNavigate,
  onSwitchToSignIn,
  onOpenConnectMachine,
  onOpenUsage,
  pushEnvOverride,
}: {
  source: BosunDataSource;
  accountKey: string;
  subpage: SettingsSubpage;
  activeThreadId?: ThreadId | null;
  onNavigate: (next: SettingsSubpage) => void;
  onSwitchToSignIn: () => unknown;
  onOpenConnectMachine?: () => void;
  onOpenUsage?: () => void;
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
    toggleThreadMuted,
    chat,
    setChat,
  } = usePreferences();
  const notifyShowContent = notifyShowContentForAccount(accountKey);

  const roster = useMachineRoster(source);
  const machines = roster.all;
  const sandboxes = useSandboxes(source, subpage.kind === "root");
  const inSandbox = (machine: Machine) => sandboxes?.devices.has(machine.id) ?? false;
  const inSandboxes = roster.active.filter(inSandbox);
  const threads = source.threads();
  const devices = source.devices();
  const push = usePushNotifications(source, relayUrl, pushEnvOverride);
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
        onOpenRuntime={runtime => onNavigate({ kind: "runtime", machineId: subpage.machineId, runtime })}
      />
    );
  }

  if (subpage.kind === "runtime") {
    const machine = machines.find(m => m.id === subpage.machineId);
    const runtime = visibleMachineRuntimes(machine).find(rt => rt.id === subpage.runtime);
    return (
      <SettingsPage testId="runtime-screen" title={runtime ? runtimeMeta(runtime.id).label : "运行时"} back={machine?.name ?? "机器"}
        onBack={() => onNavigate({ kind: "machine", machineId: subpage.machineId })}>
        {machine && runtime ? <>
          <p className="settings-note">{RUNTIME_CREDENTIAL_STATEMENT}</p>
          <RuntimeDetail source={source} machine={machine} runtime={runtime} now={Date.now()} onOpenUsage={onOpenUsage} />
        </> : <p className="settings-page__missing">此运行时暂不可用</p>}
      </SettingsPage>
    );
  }

  if (subpage.kind === "login-methods" && source.loginMethods) {
    return (
      <SettingsPage testId="settings-login-methods" title="登录方式" back="账号与设备" onBack={() => onNavigate({ kind: "account" })}>
        <LoginMethodsPage port={source.loginMethods} heading={false} />
      </SettingsPage>
    );
  }

  if (subpage.kind === "account" || subpage.kind === "login-methods") {
    return (
      <SettingsPage testId="settings-account" title="账号与设备" onBack={() => onNavigate({ kind: "root" })}>
        <AccountPage
          phone
          source={source}
          onSignOut={onSwitchToSignIn}
          onAddDevice={onOpenConnectMachine}
          onOpenLoginMethods={() => onNavigate({ kind: "login-methods" })}
          onServerChange={source.mode === "demo" ? undefined : setRelayUrl}
          allowInsecureServer={isLoopbackBrowserOrigin()}
        />
      </SettingsPage>
    );
  }

  if (subpage.kind === "notifications") {
    const { permission, supported } = push.env;
    const reason = !push.transportSupported ? "当前客户端暂不支持开启网页推送"
      : !push.serverSupported ? "当前服务暂未开启推送通知"
      : !push.online ? "连接已断开，恢复连接后可修改"
      : "推送只含固定的提醒，不含对话或命令内容。";
    const canAsk = permission === "default" && supported && push.transportSupported && source.mode !== "demo";
    const current = activeThreadForMute && !mutedThreadEntries.some(entry => entry.id === activeThreadForMute.id) ? activeThreadForMute : null;
    return (
      <SettingsPage testId="settings-notifications-page" title="审批提醒" onBack={() => onNavigate({ kind: "root" })}
        trailing={(
          <ActionButton type="button" data-testid="web-push-refresh" aria-label={push.checking ? "检查中…" : "刷新"} disabled={push.checking || push.pending}
            onClick={() => push.refresh()}>
            {push.checking ? <Spinner /> : <Icon name="refresh" size={18} />}
          </ActionButton>
        )}>
        {push.env.needsIosHomeScreenInstall && (
          <p className="set-info" data-testid="ios-pwa-guide">在 Safari 点击分享 → 添加到主屏幕即可接收审批推送</p>
        )}
        <Group note={reason}>
          <div className="settings-row">
            <span className="settings-row__title">通知</span>
            <Toggle testId="web-push-toggle" label="审批通知推送" checked={push.enabled}
              disabled={push.pending || !push.transportSupported || !push.serverSupported || (!push.online && !push.enabled)
                || (source.mode !== "demo" && (!supported || permission === "denied"))}
              onChange={() => push.toggle()} />
          </div>
          <div className="settings-row">
            <span className="settings-row__title">在提醒中显示内容</span>
            <Toggle testId="notify-content-toggle" label="窗口内提醒显示内容" checked={notifyShowContent}
              onChange={on => setNotifyShowContentForAccount(accountKey, on)} />
          </div>
          <div className="settings-row">
            <span className="settings-row__title">系统通知</span>
            <span className="settings-row__value" data-testid="web-push-permission">{PERMISSIONS[permission]}</span>
            {canAsk && <Button testId="notify-permission-btn" label="允许" compact busy={push.pending} onClick={() => push.requestPermission()} />}
          </div>
        </Group>
        {push.errorMessage ? (
          <div className="settings-push-error">
            <ErrorLine testId="web-push-error">{push.errorMessage}</ErrorLine>
            {push.failedAction && <Button testId="web-push-retry" label="重试" compact busy={push.pending} onClick={() => push.retry()} />}
          </div>
        ) : push.statusMessage && <p className="settings-note" data-testid="web-push-status">{push.statusMessage}</p>}

        {(current || mutedThreadEntries.length > 0) && (
          <Group label="静音">
            {current && (
              <button type="button" className="settings-row" data-testid="notify-mute-current" onClick={() => toggleThreadMuted(accountKey, current.id)}>
                <span className="settings-row__title truncate">{current.title}</span>
                <span className="settings-row__value">静音</span>
              </button>
            )}
            {mutedThreadEntries.map(entry => (
              <button key={entry.id} type="button" className="settings-row" data-testid={`unmute:${entry.id}`} aria-label={`取消静音 ${entry.title}`}
                onClick={() => toggleThreadMuted(accountKey, entry.id)}>
                <span className="settings-row__title truncate">{entry.title}</span>
                <span className="settings-row__value">取消静音</span>
              </button>
            ))}
          </Group>
        )}
        <p className="settings-note" data-testid="notify-lockscreen-note">锁屏预览与勿扰模式由系统通知设置管理。</p>
      </SettingsPage>
    );
  }

  if (subpage.kind === "chat") {
    return (
      <SettingsPage testId="settings-chat-page" title="聊天" onBack={() => onNavigate({ kind: "root" })}>
        <Group label="输入框">
          <div className="settings-row">
            <span className="settings-row__title">跨设备同步草稿</span>
            <Toggle testId="settings-sync-drafts" label="跨设备同步草稿" checked={chat.syncDrafts} onChange={syncDrafts => setChat({ syncDrafts })} />
          </div>
        </Group>
        <p className="settings-note">{DRAFT_SYNC_NOTE}</p>
        {canListen() && <PhoneVoiceGroup />}
        <Group label="回复生成中再发消息">
          <PickerRow testId="settings-during-run" label="默认行为" value={duringRun} choices={DURING_RUN} onChange={setDuringRun} />
          <PickerRow testId="settings-subtask-replies" label="回复子任务发给" value={chat.subtaskReplies} choices={SUBTASK_REPLIES}
            onChange={subtaskReplies => setChat({ subtaskReplies })} />
        </Group>
        <Group label="活动">
          <PickerRow testId="settings-tool-display" label="聊天中的工具调用" value={chat.toolDisplay} choices={TOOL_DISPLAYS}
            onChange={toolDisplay => setChat({ toolDisplay })} />
          <div className="settings-row">
            <span className="settings-row__title">显示执行位置</span>
            <Toggle testId="settings-execution-location" label="显示执行位置" checked={chat.executionLocation}
              onChange={executionLocation => setChat({ executionLocation })} />
          </div>
        </Group>
        <Group label="达到用量上限时">
          <UsageLimitSettings source={source} />
        </Group>
        <Group label="键盘">
          <PickerRow testId="settings-send-key" label="发送快捷键" value={sendKey} choices={SEND_KEYS} onChange={setSendKey} />
        </Group>
      </SettingsPage>
    );
  }

  const more = MORE_PAGES.find(({ kind }) => kind === subpage.kind);
  if (more) {
    return (
      <SettingsPage testId={`settings-${more.kind}`} title={more.title} onBack={() => onNavigate({ kind: "root" })}>
        {more.kind === "usage-access" && source.machineTools && <PhoneUsageAccess machines={roster.active} tools={source.machineTools} />}
        {more.kind === "privacy" && <PrivacyPage phone source={source} relayUrl={relayUrl} />}
        {more.kind === "storage" && <PhoneStorage port={source.storage} />}
        {more.kind === "import" && <ImportPage phone source={source} />}
      </SettingsPage>
    );
  }

  const allowedAgents = usageAgents(roster.active).filter(id => roster.active.some(machine => machine.usageConsent?.allowedRuntimes.includes(id))).length;
  const profile = source.account?.() ?? {};
  const demo = source.mode === "demo";
  const name = profile.name || profile.email?.split("@")[0]?.trim() || (demo ? "Demo" : "Bosun 账号");
  const machineRow = (machine: Machine) => (
    <button key={machine.id} type="button" className="settings-row settings-row--icon" data-testid={`settings-machine:${machine.id}`}
      data-offline={!machine.online || undefined} onClick={() => onNavigate({ kind: "machine", machineId: machine.id })}>
      <span className="settings-glyph"><Icon name={phoneGlyph(machine)} size={18} /></span>
      <span className="settings-runtime">
        <b>{machine.name}{machine.isLocal && <small data-testid={`settings-machine-local:${machine.id}`}>本机</small>}</b>
        <span>{!machine.presenceUnknown && <StateDot on={machine.online} />}<span className="truncate">{machineLine(machine)}</span></span>
      </span>
      <Icon name="chevron-right" size={14} color="var(--helper)" />
    </button>
  );
  return (
    <SettingsPage testId="settings-tab" title="设置">
      <div className="settings-group">
        <button type="button" className="settings-row settings-account" data-testid="settings-row-account" aria-label="账号与设备"
          onClick={() => onNavigate({ kind: "account" })}>
          <span aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
          <div>
            <b className="truncate">{name}</b>
            <small>{devices.filter(d => d.revokedAt === undefined && !roster.replaced.has(d.device)).length} 台设备 · {demo ? "演示模式" : "云端加密同步已开启"}</small>
          </div>
          <Icon name="chevron-right" size={14} color="var(--helper)" />
        </button>
      </div>

      <Group label="机器" action={onOpenConnectMachine && machines.length > 0 && (
        <button type="button" data-testid="settings-connect-machine-btn" onClick={onOpenConnectMachine}>添加</button>
      )}>
        {roster.active.filter(machine => !inSandbox(machine)).map(machineRow)}
        {machines.length === 0 && (
          <div className="settings-empty" data-testid="settings-machines-empty-guide">
            <b>还没有已连接的机器</b>
            <p>生成一条只能用一次的安装命令，在 Linux 或 macOS 机器的终端里运行，它就会加入你的账号。</p>
            {onOpenConnectMachine && (
              <Button testId="settings-connect-machine-btn" label="连接机器" variant="primary" leading={<Icon name="plus" size={14} />} onClick={onOpenConnectMachine} />
            )}
          </div>
        )}
      </Group>

      {inSandboxes.length > 0 && <Group label="Sandbox">{inSandboxes.map(machineRow)}</Group>}

      {roster.inactive.length > 0 && (
        <Group label="已停用 / 已合并的旧设备" testId="inactive-machines-group">
          {roster.inactive.map(entry => (
            <button key={entry.machine.id} type="button" className="settings-row settings-row--icon" data-testid={`settings-machine:${entry.machine.id}`}
              data-offline onClick={() => onNavigate({ kind: "machine", machineId: entry.machine.id })}>
              <span className="settings-glyph"><Icon name={phoneGlyph(entry.machine)} size={18} /></span>
              <span className="settings-runtime">
                <b>{entry.machine.name}</b>
                <span className="truncate">
                  {entry.reason === "superseded" ? `已归并至 ${entry.by.name}`
                    : entry.reason === "left" ? "已退出账号"
                    : entry.machine.presenceUnknown ? "在线状态未知 · 已停用（可恢复）" : "已停用（可恢复）"}
                </span>
              </span>
              <Icon name="chevron-right" size={14} color="var(--helper)" />
            </button>
          ))}
        </Group>
      )}

      <Group label="这台设备">
        <ValueRow testId="settings-row-notifications" label="审批提醒" value={push.pending ? "处理中…" : push.enabled ? "已开启" : "未开启"}
          onClick={() => onNavigate({ kind: "notifications" })} />
        <ValueRow testId="settings-row-chat" label="聊天" value={DURING_RUN.find(option => option.id === duringRun)!.label}
          onClick={() => onNavigate({ kind: "chat" })} />
      </Group>

      <Group label="显示偏好">
        <PickerRow testId="settings-theme" label="外观" value={theme} choices={THEMES} onChange={setTheme} />
        {source.machineTools && machines.length > 0 && (
          <ValueRow testId="settings-row-usage-access" label="用量权限" value={`已允许 ${allowedAgents} 项`} onClick={() => onNavigate({ kind: "usage-access" })} />
        )}
        <PickerRow testId="settings-chart-style" label="用量图表样式" value={usageChartStyle} choices={CHART_STYLES} onChange={setUsageChartStyle} />
      </Group>

      <Group>
        <ValueRow testId="settings-row-privacy" label="隐私与加密" value="端到端" onClick={() => onNavigate({ kind: "privacy" })} />
        {source.storage && (
          <ValueRow testId="settings-row-storage" label="存储" value={formatS3StorageSummary(source.storage.status())} onClick={() => onNavigate({ kind: "storage" })} />
        )}
        {machines.some(machine => machine.nativeImportConsent !== undefined) && (
          <ValueRow testId="settings-row-import" label="导入" onClick={() => onNavigate({ kind: "import" })} />
        )}
      </Group>
    </SettingsPage>
  );
}
