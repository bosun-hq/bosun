import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isThreadHandedOver, type TerminalErrorCode, type TerminalTabs, type TerminalTabView, type ThreadSnapshot, type ToolStep } from "@bosun/client-core";
import { NO_PROJECT_TERMINAL, withoutProject, type Terminals } from "../state/terminals.ts";
import { Icon } from "./Icon.tsx";
import type { TerminalSurface } from "./terminal-surface.ts";
import "../styles/terminal.css";

const SLOW_MS = 10_000;

const ADD_FAILURE = {
  unsupported: "这台机器不提供终端",
  offline: "机器离线，暂时无法打开终端",
  limit: "终端数量已达上限",
  invalid_size: "终端尺寸无效",
  disposed: "终端已关闭",
} as const;

const FAILURE: Record<TerminalErrorCode, string> = {
  denied: "这台设备没有此项目的终端权限",
  terminal_disabled: "这台机器已关闭终端访问",
  terminal_denied: "这台设备没有此项目的终端权限",
  terminal_unpinned: "无法验证项目文件夹。请在目标机器上检查文件夹是否存在，以及 Bosun 是否有访问权限。",
  stale: "终端已失效，请新建终端",
  busy: "机器暂时无法打开更多终端，请稍后重试",
  unavailable: "终端无法连接，请新建终端",
  invalid_cursor: "无法恢复终端输出，请新建终端",
  unknown_project: "找不到这个项目，无法在此打开终端",
  project_removed: "项目已移除，无法打开终端",
  relay_upgrade_required: "升级 Bosun 后再连接终端",
  relay_origin_mismatch: "中继地址不匹配，请检查 Bosun 的服务器配置",
};
/** Another try gives the same answer. */
const FINAL: ReadonlySet<TerminalErrorCode> = new Set(["denied", "terminal_denied", "terminal_disabled"]);

const NOTICE = {
  clear_input: "部分输入未确认，按 Control-C 清除后继续",
  queue_full: "终端输入缓冲已满，这次输入未发送",
  not_sent: "部分输入未确认，请检查终端后再输入",
} as const;

function linkStatus(tab: TerminalTabView | undefined, slow: boolean): string {
  if (!tab) return "";
  if (tab.state === "connecting") return slow ? "正在等待工作机器建立终端连接，已超过 10 秒…" : "正在连接…";
  if (tab.state === "reconnecting") return slow ? "正在等待重新连接到终端会话，已超过 10 秒…" : "正在重新连接…";
  if (tab.error) return FAILURE[tab.error];
  if (tab.state === "closed") return "终端已关闭";
  if (tab.state === "exited") return tab.exit?.code != null ? `进程已退出 · ${tab.exit.code}` : "进程已退出";
  return "";
}

function StripButton({ label, testId, pressed, onClick, children }: {
  label: string; testId: string; pressed?: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button type="button" className="terminal-strip__button" aria-label={label} title={label} data-testid={testId}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })} onClick={onClick}>
      {children}
    </button>
  );
}

/** Draws the terminal of one tab. A new surface asks the machine for everything that the terminal said. */
function Surface({ tabs, id }: { tabs: TerminalTabs; id: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let surface: TerminalSurface | undefined;
    let detach: (() => void) | undefined;
    let gone = false;
    import("./terminal-surface.ts").then(({ openTerminalSurface }) => {
      if (gone || !host.current) return;
      surface = openTerminalSurface(host.current, {
        input: bytes => void tabs.input(id, bytes),
        resize: (cols, rows) => void tabs.resize(id, cols, rows),
        title: title => void tabs.setTitle(id, title, "terminal"),
      });
      tabs.resize(id, surface.size.cols, surface.size.rows);
      detach = tabs.attachSink(id, surface.sink);
      surface.focus();
    }).catch(() => { if (!gone) setFailed(true); });
    return () => {
      gone = true;
      detach?.();
      surface?.dispose();
    };
  }, [tabs, id]);
  return failed
    ? <div className="terminal__status" role="alert">终端没有加载成功，请刷新页面。</div>
    : <div ref={host} className="terminal__surface" data-testid={`terminal-surface:${id}`} />;
}

/** The terminals of a thread: tabs with +, and the one that is chosen. `onClose` ends the panel. */
export function TerminalView({ tabs, onClose, actions, children }: {
  tabs: TerminalTabs;
  onClose: () => void;
  /** More buttons beside the close button. */
  actions?: React.ReactNode;
  /** Shown in place of the terminal. */
  children?: React.ReactNode;
}) {
  const snapshot = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  const [failure, setFailure] = useState("");
  const focused = snapshot.tabs.find(({ id }) => id === snapshot.focusedId);
  const waiting = focused?.state === "connecting" || focused?.state === "reconnecting" ? `${focused.id}:${focused.state}` : undefined;
  const [slow, setSlow] = useState<string>();
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(waiting), SLOW_MS);
    return () => { clearTimeout(timer); setSlow(undefined); };
  }, [waiting]);

  const add = () => {
    const result = tabs.add();
    setFailure(result.ok ? "" : ADD_FAILURE[result.reason]);
  };
  // Terminals attach again when they show. While they are hidden, they go on without this client.
  useEffect(() => {
    tabs.setPanelVisible(true);
    if (tabs.getSnapshot().tabs.length === 0) add();
    return () => tabs.setPanelVisible(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs]);

  const closeTab = (id: string) => {
    tabs.close(id);
    if (tabs.getSnapshot().tabs.length === 0) onClose();
  };
  const retry = () => {
    if (focused) tabs.close(focused.id);
    add();
  };
  const status = [focused ? linkStatus(focused, slow === waiting) : failure, focused?.inputNotice && NOTICE[focused.inputNotice]].filter(Boolean).join(" · ");
  const canRetry = focused ? Boolean(focused.error && !FINAL.has(focused.error)) : Boolean(failure);

  return (
    <div className="terminal" data-testid="terminal-view">
      <div className="terminal-strip">
        <div className="terminal-strip__tabs" role="group" aria-label="终端">
          {snapshot.tabs.map(tab => {
            const active = tab.id === snapshot.focusedId;
            return (
              <div key={tab.id} className="terminal-tab" data-active={active}>
                <button type="button" className="terminal-tab__main" aria-pressed={active} title={tab.title} data-testid={`terminal-tab:${tab.id}`} onClick={() => tabs.focus(tab.id)}>
                  <Icon name="terminal-prompt" size={14} />
                  <span className="truncate">{tab.title}</span>
                </button>
                {active && (
                  <button type="button" className="terminal-tab__close" aria-label={`关闭 ${tab.title}`} data-testid={`terminal-close:${tab.id}`} onClick={() => closeTab(tab.id)}>
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {snapshot.canAdd && <StripButton label="新建终端" testId="terminal-add" onClick={add}><Icon name="plus" size={14} /></StripButton>}
        <span className="terminal-strip__gap" />
        {actions}
      </div>
      {children ?? <>
        {focused && <Surface key={focused.id} tabs={tabs} id={focused.id} />}
        {status && (
          <div className="terminal__status" role="status" data-testid="terminal-status">
            <span>{status}</span>
            {canRetry && <button type="button" className="terminal__retry" data-testid="terminal-retry" onClick={retry}>重试</button>}
          </div>
        )}
      </>}
    </div>
  );
}

/** Why a thread's machine offers no terminals now. */
export function TerminalUnavailable({ terminals, snapshot }: { terminals: Terminals | undefined; snapshot: ThreadSnapshot }) {
  const { summary } = snapshot;
  const machine = terminals?.machine(summary);
  const policy = machine?.terminalPolicy;
  const text = withoutProject(summary) ? NO_PROJECT_TERMINAL
    : summary.location.machineRemoved ? "这个会话所在的机器已移除，不能打开终端"
    : isThreadHandedOver(summary) ? "这个会话已经或正在移到别的机器，不能在这里打开终端"
    : terminals && !machine ? "找不到这个会话所在的机器，暂时无法打开终端"
    : !terminals?.offered(summary) ? "这个客户端不能打开终端"
    : policy && (policy.localOverride ?? policy.mode) === "disabled"
      ? policy.localOverride ? "这台机器在本机关闭了终端访问" : "这台机器已关闭终端访问。可以在设置的机器页打开“允许从客户端打开终端”。"
      : machine?.online ? ADD_FAILURE.unsupported : ADD_FAILURE.offline;
  return <div className="terminal__status" data-testid="terminal-unavailable">{text}</div>;
}

/** The command of a step that ran one, as it was typed. Tools that are no shell are not commands, whatever their input is. */
function commandOf(step: ToolStep): string | undefined {
  if (step.kind !== "shell") return undefined;
  const typed = step.code || step.call?.target || step.title;
  return typed.trim() ? typed : undefined;
}

/** How a recorded command ended, when that is not simply well. A command that found nothing is not a failure. */
function endOf(step: ToolStep): { text: string; tone: "dim" | "bad" } | undefined {
  if (step.status === "running") return { text: "进行中，尚未结束", tone: "dim" };
  if (step.status === "declined") return { text: "已拒绝，没有运行", tone: "bad" };
  if (step.status === "interrupted") return { text: "已中断", tone: "bad" };
  if (step.call?.noMatches) return undefined;
  if (step.exitCode !== undefined && step.exitCode !== 0) return { text: `退出码 ${step.exitCode}`, tone: "bad" };
  if (step.status === "failed") return { text: step.exitCode === undefined ? "失败，没有退出码" : "失败", tone: "bad" };
  return undefined;
}

/** What the agent of the thread ran, as it was recorded. */
function CommandLog({ snapshot }: { snapshot: ThreadSnapshot }) {
  const commands = useMemo(() => snapshot.items.flatMap(item => item.kind === "tool_run"
    ? item.steps.flatMap(step => {
      const command = commandOf(step);
      return command === undefined ? [] : [{ step, command }];
    })
    : []), [snapshot.items]);
  return (
    <div className="terminal-log mono" data-testid="terminal-log">
      {commands.length === 0 && <div className="terminal-log__empty">智能体还没有运行过命令。</div>}
      {commands.map(({ step, command }) => {
        const end = endOf(step);
        return (
          <div key={step.id} className="terminal-log__entry" data-testid={`terminal-log-entry:${step.id}`} data-status={step.status}>
            {/* Lines and their indentation stay as they were typed. */}
            <pre className="terminal-log__command">{`$ ${command}`}</pre>
            {step.output && <pre>{step.output}</pre>}
            {step.outputTruncated && <div className="terminal-log__note">输出已截断，只记录了开头部分</div>}
            {end && <div className={end.tone === "bad" ? "terminal-log__exit" : "terminal-log__note"}>{end.text}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** The panel under the thread: its terminals, or what its agent ran. */
export function TerminalDock({ terminals, snapshot, onClose }: { terminals: Terminals | undefined; snapshot: ThreadSnapshot; onClose: () => void }) {
  const [maximized, setMaximized] = useState(false);
  const [log, setLog] = useState(false);
  const tabs = terminals?.of(snapshot.summary);
  const actions = <>
    {tabs && (
      <StripButton label="智能体运行过的命令" testId="terminal-log-toggle" pressed={log} onClick={() => setLog(shown => !shown)}>
        <Icon name="list" size={14} />
      </StripButton>
    )}
    <StripButton label={maximized ? "还原终端" : "最大化终端"} testId="terminal-maximize" onClick={() => setMaximized(value => !value)}>
      <Icon name={maximized ? "minimize-2" : "maximize-2"} size={13} />
    </StripButton>
    <StripButton label="关闭终端面板" testId="terminal-hide" onClick={onClose}><Icon name="x" size={14} /></StripButton>
  </>;
  return (
    <section className="terminal-dock" data-testid="terminal-dock" data-maximized={maximized || undefined} aria-label="终端面板">
      {tabs ? (
        <TerminalView tabs={tabs} onClose={onClose} actions={actions}>{log ? <CommandLog snapshot={snapshot} /> : undefined}</TerminalView>
      ) : (
        <div className="terminal">
          <div className="terminal-strip">
            <strong className="terminal-strip__title">智能体运行过的命令</strong>
            <span className="terminal-strip__gap" />
            {actions}
          </div>
          <TerminalUnavailable terminals={terminals} snapshot={snapshot} />
          <CommandLog snapshot={snapshot} />
        </div>
      )}
    </section>
  );
}
