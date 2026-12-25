import React, { useEffect, useState } from "react";
import {
  compactNumber,
  formatBytes,
  formatMoney,
  PULL_REQUEST_STATE_LABEL,
  threadContext,
  workspaceKind,
  reportedThreadUsage, threadUsage,
  type ArtifactItem,
  type BosunDataSource,
  type Machine,
  type SubtaskItem,
  type SubtaskState,
  type ThreadId,
  type ThreadSnapshot,
  type UsageTotal,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { GitHubAnchor } from "./pr-panel/GitHubAnchor.tsx";
import { subtaskStateLabel } from "./OrchestrationMapView.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { WorkspaceSection } from "./WorkspaceChip.tsx";

/** The card, its distance to the edge and the gap to the thread. */
export const DETAILS_RESERVE = 340 + 12 + 12;
const MIN_THREAD_COLUMN = 480;
/** Whether the thread keeps enough room next to the card. Otherwise the card lies over it. */
export const detailsFitBeside = (width: number) => width - DETAILS_RESERVE >= MIN_THREAD_COLUMN;

const SUBTASK_TONE: Partial<Record<SubtaskState, string>> = {
  waiting_approval: "warning",
  not_started: "warning",
  paused: "warning",
  waiting_input: "info",
  running: "success",
  done: "success",
  failed: "danger",
  declined: "muted",
  cancelled: "muted",
};

const grouped = (value: number) => Math.round(value).toLocaleString("en-US");

function Section({ title, testId, children }: { title?: string; testId?: string; children: React.ReactNode }) {
  return (
    <section className="bosun-details__section" data-testid={testId}>
      {title && <h3>{title}</h3>}
      {children}
    </section>
  );
}

function ContextUse({ context, runtime }: { context: { used: number; size: number }; runtime: string }) {
  const { used, size } = context;
  const left = Math.max(0, size - used);
  return (
    <div className="bosun-context" data-testid="details-context">
      <div className="bosun-context__head">
        <b>上下文占用</b>
        <span className="tabular" title={`${grouped(used)} / ${grouped(size)} token`}>
          {compactNumber(used)} / {compactNumber(size)} · {Math.round((used / size) * 100)}%
        </span>
      </div>
      <div className="bosun-context__grid" role="img" aria-label={`已用 ${grouped(used)}，剩余 ${grouped(left)} token`}>
        {Array.from({ length: 40 }, (_, i) => (
          <i key={i} style={{ "--used": Math.max(0, Math.min(1, (used / size) * 40 - i)) } as React.CSSProperties} />
        ))}
      </div>
      <div className="bosun-context__legend tabular">
        <span title={`${grouped(used)} token`}><i />已用 {compactNumber(used)}</span>
        <span title={`${grouped(left)} token`}><i />剩余 {compactNumber(left)}</span>
      </div>
      <p className="bosun-details__note">{runtime} 上报</p>
    </div>
  );
}

function Spend({ usage, runtime }: { usage: { last: UsageTotal; total: UsageTotal }; runtime: string }) {
  const row = (label: string, of: (total: UsageTotal) => number) => (
    <tr>
      <td>{label}</td>
      {[usage.last, usage.total].map((total, i) => <td key={i} title={`${grouped(of(total))} token`}>{compactNumber(of(total))}</td>)}
    </tr>
  );
  return (
    <div className="bosun-spend" data-testid="details-usage">
      <table>
        <thead><tr><th><b>费用和 token</b></th><th>最近一轮</th><th>整个会话</th></tr></thead>
        <tbody>
          {usage.total.costUsd !== undefined && (
            <tr>
              <td>费用</td>
              {[usage.last, usage.total].map((total, i) => <td key={i}><b>{total.costUsd === undefined ? "未上报" : formatMoney(total.costUsd)}</b></td>)}
            </tr>
          )}
          {row("输入", total => total.input)}
          {row("其中缓存", total => total.cachedInput)}
          {row("输出", total => total.output)}
        </tbody>
      </table>
      {usage.total.costUsd === undefined && <p className="bosun-details__note">{runtime} 没有上报这个会话的费用。</p>}
    </div>
  );
}

function machineState(machine: Machine | null): string {
  if (!machine) return "离线";
  if (machine.presenceUnknown) return "在线状态未知";
  if (machine.online) return ["在线", "双向可达", machine.lastSeen].filter(Boolean).join(" · ");
  return machine.lastSeen ? `离线 · 最后在线 ${machine.lastSeen}` : "离线";
}

/** What the open thread runs on, what it used and what belongs to it. */
export function DetailsPanel({ source, snapshot, machine, subtasks, beside, onClose, onOpenMachineSettings, onOpenSubtask, onOpenThread, onOpenArtifact }: {
  source: BosunDataSource;
  snapshot: ThreadSnapshot;
  machine: Machine | null;
  subtasks: readonly SubtaskItem[];
  beside: boolean;
  onClose: () => void;
  onOpenMachineSettings: (machineId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenArtifact: (artifact: ArtifactItem) => void;
}) {
  const { summary } = snapshot;
  const { location, pullRequest } = summary;
  const context = threadContext(snapshot, machine);
  const usage = threadUsage(snapshot.runUsage) ?? reportedThreadUsage(summary.id, machine);
  const artifacts = snapshot.items.filter((item): item is ArtifactItem => item.kind === "artifact");
  const running = subtasks.filter(task => task.state === "running" || task.state.startsWith("waiting")).length;
  const earlier = summary.earlier ?? [];
  const [earlierOpen, setEarlierOpen] = useState(false);
  useEffect(() => setEarlierOpen(false), [summary.id]);

  useEffect(() => {
    if (beside) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [beside, onClose]);

  return (
    <>
      {!beside && <div className="bosun-details-scrim" onClick={onClose} />}
      <aside className={`bosun-details${beside ? "" : " bosun-details--overlay"}`} aria-label="线程详情" data-testid="details-popover">
        <button type="button" className="bosun-details__machine" title="打开机器设置" onClick={() => onOpenMachineSettings(location.machineId)}>
          <span><Icon name="monitor" color="var(--description)" /><i data-online={machine?.online || undefined} /></span>
          <span className="bosun-details__text">
            <strong style={{ fontWeight: 500 }}>{location.machineName}</strong>
            <small>{machineState(machine)}</small>
          </span>
        </button>
        <div className="bosun-details__facts">
          <div><RuntimeLogo runtime={location.runtime} size={14} /><span>{location.runtime} · {location.model || "默认模型"}</span></div>
          {location.branch && !workspaceKind(summary) && <div><Icon name="branch" size={14} /><span>{location.branch}</span></div>}
          <WorkspaceSection key={summary.id} source={source} thread={summary} onOpenThread={onOpenThread} />
        </div>

        <Section>
          {context && <ContextUse context={context} runtime={location.runtime} />}
          {usage && <Spend usage={usage} runtime={location.runtime} />}
          {!context && !usage && <p className="bosun-details__note" data-testid="details-usage-none">{location.runtime} 还没有上报这个会话的上下文、token 和费用。</p>}
        </Section>

        {pullRequest && (
          <Section>
            <GitHubAnchor className="bosun-details__row" threadId={summary.id} href={pullRequest.url} data-testid="details-pr">
              <Icon name="pull-request" color={pullRequest.state === "closed" ? "var(--danger)" : "var(--success)"} />
              <span className="bosun-details__text">
                <span>{pullRequest.title ?? pullRequest.repo}</span>
                <small>#{pullRequest.number}{pullRequest.state ? ` · ${PULL_REQUEST_STATE_LABEL[pullRequest.state]}` : ""}</small>
              </span>
            </GitHubAnchor>
          </Section>
        )}

        {(snapshot.changedFiles?.length ?? 0) > 0 && (
          <Section title={`变更文件 · ${snapshot.changedFiles!.length}`}>
            {snapshot.changedFiles!.slice(0, 6).map(path => <span key={path} className="mono truncate bosun-details__file" title={path}>{path}</span>)}
          </Section>
        )}

        {artifacts.length > 0 && (
          <Section title="产物">
            {artifacts.map(artifact => (
              <button key={artifact.id} type="button" className="bosun-details__row" data-testid={`details-artifact:${artifact.id}`} onClick={() => onOpenArtifact(artifact)}>
                <Icon name="file" size={15} color="var(--description)" />
                <span className="bosun-details__text">
                  <span>{artifact.title}</span>
                  <small>{[`v${artifact.version}`, artifact.bytes ? formatBytes(artifact.bytes) : ""].filter(Boolean).join(" · ")}</small>
                </span>
                <Icon name="chevron-right" size={14} color="var(--description)" />
              </button>
            ))}
          </Section>
        )}

        <Section title={running ? `会话关系 · ${running} 个运行中` : "会话关系"} testId="thread-relationships">
          {subtasks.length === 0 && <span style={{ fontSize: 13, color: "var(--helper)" }}>没有子任务</span>}
          {subtasks.map(task => (
            <button key={task.id} type="button" className="bosun-details__row" data-testid={`details-subtask:${task.id}`} onClick={() => onOpenSubtask?.(summary.id, task)}>
              <RuntimeLogo runtime={task.runtime} size={14} />
              <span className="bosun-details__text">
                <span>{task.title}</span>
                <small>{task.machine} · {task.runtime}</small>
              </span>
              <span className={`badge badge--${SUBTASK_TONE[task.state] ?? "neutral"}`}>{subtaskStateLabel(task.state)}</span>
              <Icon name="chevron-right" color="var(--subtitle)" />
            </button>
          ))}
          {earlier.length > 0 && (
            <button type="button" className="bosun-details__row" aria-expanded={earlierOpen} data-testid="previous-agents" onClick={() => setEarlierOpen(open => !open)}>
              <span className="bosun-details__text"><span>之前的智能体</span></span>
              <span className="tabular" style={{ fontSize: 14, color: "var(--description)" }}>{earlier.length}</span>
              <Icon name={earlierOpen ? "chevron-down" : "chevron-right"} size={14} color="var(--description)" />
            </button>
          )}
          {earlierOpen && earlier.map(thread => (
            <button key={thread.id} type="button" className="bosun-details__row" style={{ paddingLeft: 12 }} disabled={!source.thread(thread.id)} onClick={() => onOpenThread(thread.id)}>
              <RuntimeLogo runtime={thread.location.runtime} size={14} />
              <span className="bosun-details__text">
                <span>{thread.title}</span>
                <small>{thread.location.machineName} · {thread.location.runtime}</small>
              </span>
            </button>
          ))}
        </Section>
      </aside>
    </>
  );
}
