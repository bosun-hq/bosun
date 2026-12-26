import React, { useEffect, useState } from "react";
import {
  compactSpan,
  runtimeByLabel,
  runtimeShort,
  type AttentionItem,
  type BosunDataSource,
  type Machine,
  type ThreadId,
  type ThreadSnapshot,
  type ThreadSummary,
  type ToolCallKind,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { useLoadPhase } from "./Loading.tsx";
import { sidebarConnectionLabel, waitingWord } from "./sidebar-model.ts";
import { Toggle } from "./kit.tsx";

const age = (since: number, now: number) => (now - since >= 60_000 ? compactSpan(now - since) : "刚刚");

/** Titles of steps can hold what an agent typed, so the bar names only the kind of work. */
const OPERATION: Readonly<Record<ToolCallKind, string>> = {
  read: "正在读取文件",
  search: "正在搜索",
  list: "正在查看目录",
  shell: "正在运行命令",
  edit: "正在编辑文件",
  web: "正在访问网页",
  mcp: "正在调用工具",
  agent: "正在委派任务",
  todo: "正在更新任务清单",
  step: "正在执行操作",
  other: "正在使用工具",
};

function currentStep(thread: ThreadSummary, open: ThreadSnapshot | undefined): string {
  const last = open?.items.at(-1);
  if (last?.kind === "assistant" && last.streaming) return "正在回复";
  if (last?.kind === "tool_run") {
    const step = last.steps.findLast(s => s.status === "running");
    if (step) return OPERATION[step.call?.kind ?? step.kind];
  }
  return `${runtimeShort(thread.location.runtime)} 运行中`;
}

/** What waits for the user, then what runs. */
export function StatusTasks({ source, now, activeThreadId, attention, running, onOpen, onOpenTasks }: {
  source: BosunDataSource;
  now: number;
  activeThreadId?: ThreadId | null;
  attention: readonly AttentionItem[];
  running: readonly ThreadSummary[];
  onOpen: (threadId: ThreadId, itemId?: string) => void;
  onOpenTasks: () => void;
}) {
  const waits = new Set(attention.map(item => item.threadId));
  const active = running.filter(t => !waits.has(t.id));
  const row = (key: string, dot: string, title: string, machine: string, since: number, step: string, open: () => void) => (
    <button key={key} type="button" className="status-list__row" data-testid={`status-task:${key}`} onClick={open}>
      <span className="status-dot" style={{ background: dot }} />
      <span className="status-list__text">
        <span className="status-list__head">
          <span className="truncate status-list__title">{title}</span>
          <span className="truncate status-list__meta">{machine} {age(since, now)}</span>
        </span>
        <span className="truncate status-list__step">{step}</span>
      </span>
    </button>
  );
  return (
    <div className="status-list" data-testid="status-tasks">
      <div className="status-list__scroll">
        {attention.length + active.length === 0 && <p className="status-list__empty">没有运行中或等你处理的任务</p>}
        {attention.map(item =>
          row(item.id, "var(--warning)", item.kind === "task_request" ? item.title : item.threadTitle, item.machineName, item.ts,
            item.kind === "task_request" ? "等你接受" : `等你${waitingWord(item)}`, () => onOpen(item.threadId, item.itemId)))}
        {attention.length > 0 && active.length > 0 && <hr />}
        {active.map(t =>
          row(t.id, runtimeByLabel(t.location.runtime)?.colorVar ?? "var(--helper)", t.title, t.location.machineName, t.updatedAt,
            currentStep(t, t.id === activeThreadId ? source.thread(t.id) : undefined), () => onOpen(t.id)))}
      </div>
      <button type="button" className="status-list__more" onClick={onOpenTasks}>打开任务面板</button>
    </div>
  );
}

const KEEP_AWAKE_KEY = "bosun:keep-awake";
const wantsAwake = () => {
  try {
    return localStorage.getItem(KEEP_AWAKE_KEY) !== "false";
  } catch {
    return true;
  }
};

/** The app starts with it on, so a choice against it is told to the app each time. */
export function useKeepAwake(source: BosunDataSource) {
  const [on, setOn] = useState(wantsAwake);
  const [failed, setFailed] = useState(false);
  const keep = source.keepAwake;
  const supported = keep !== undefined;
  const tell = (next: boolean) => {
    keep?.(next).then(() => setFailed(false), () => setFailed(true));
  };
  useEffect(() => {
    if (supported && !on) tell(false);
    // Only when the source changes: the switch tells the app itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, supported]);
  return supported
    ? {
        on,
        failed,
        set: (next: boolean) => {
          setOn(next);
          try {
            localStorage.setItem(KEEP_AWAKE_KEY, String(next));
          } catch {
            // It still holds until the app closes.
          }
          tell(next);
        },
      }
    : undefined;
}

/** Each machine with what it runs, the relay, and whether this computer stays awake. */
export function StatusMachines({ source, now, machines, running, awake, onOpenMachine, onConnect }: {
  source: BosunDataSource;
  now: number;
  machines: readonly Machine[];
  running: readonly ThreadSummary[];
  awake: ReturnType<typeof useKeepAwake>;
  onOpenMachine: (machineId: string) => void;
  onConnect?: () => void;
}) {
  const connection = source.connection();
  const connected = connection === "connected";
  const slow = useLoadPhase(!connected && connection !== "needs_recovery") === "slow";
  const stateOf = (m: Machine): string => {
    const count = running.filter(t => t.location.machineId === m.id).length;
    if (m.online) return count > 0 ? `${count} 运行中` : "在线";
    if (m.presenceUnknown) return "状态未知";
    if (m.lastSeenAt !== undefined && now - m.lastSeenAt >= 60_000) return `离线 ${compactSpan(now - m.lastSeenAt)}`;
    return m.lastSeen ? `离线 · ${m.lastSeen}` : "离线";
  };
  const local = machines.find(m => m.isLocal)?.id;
  const holds = running.some(t => local === undefined || t.location.machineId === local);
  return (
    <div className="status-list" data-testid="connection-details">
      <div className="status-list__scroll">
        {machines.map(m => (
          <button key={m.id} type="button" className="status-list__line" data-testid={`connection-machine:${m.id}`} onClick={() => onOpenMachine(m.id)}>
            <span className="status-dot" style={{ background: m.online ? "var(--success)" : "var(--fill-strong)" }} />
            <span className="truncate status-list__name">{m.name}</span>
            <span className="status-list__meta">{stateOf(m)}</span>
          </button>
        ))}
        {onConnect && (
          <button type="button" className="status-list__line" data-testid="status-connect-machine-btn" onClick={onConnect}>
            <Icon name="plus" size={13} />
            <span className="status-list__name">{machines.length === 0 ? "连接机器" : "连接新机器"}</span>
          </button>
        )}
      </div>
      <hr />
      <div className="status-list__line" data-testid="connection-relay">
        <Icon name={connected ? "lock" : "offline"} size={13} color={connected ? "var(--success-fg)" : "var(--warning-fg)"} />
        <span className="status-list__name">服务器</span>
        <span className="status-list__meta" style={connected ? undefined : { color: "var(--warning-fg)" }}>{sidebarConnectionLabel(connection, false, slow)}</span>
      </div>
      {awake && (
        <div className="status-list__line status-list__awake" data-testid="keep-awake">
          <span className="status-list__name">
            这台机器有任务时不休眠
            {awake.failed ? <small>无法启用防休眠</small> : awake.on && holds && <small>正在防止休眠</small>}
          </span>
          <Toggle label="这台机器有任务时不休眠" checked={awake.on} onChange={awake.set} />
        </div>
      )}
    </div>
  );
}
