import React, { useEffect, useMemo, useRef, useState } from "react";
import { Monitor, Plus, Server } from "lucide-react";
import {
  formatRelativeTime,
  canReopenSubtask,
  canRetrySubtask,
  reopenSubtask,
  retryCount,
  type BosunDataSource,
  type SubtaskItem,
  type SubtaskState,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { ActionButton } from "./kit.tsx";
import { SubtaskRetryDialog } from "./SubtaskRetryDialog.tsx";

export const TILE_W = 220;
const TILE_MARGIN = 24;
export const TILE_H = 84;
const COL_GAP = 64;
const ROW_GAP = 12;
const PAD = 24;
const NARROW_MAP_BREAKPOINT = 760;

export type TaskBoardViewMode = "list" | "map";
export type TaskDotTone = "attention" | "progress" | "ok" | "failed" | "idle" | "ended";

export function subtaskDotTone(state: SubtaskState): TaskDotTone {
  switch (state) {
    case "waiting_approval":
    case "waiting_input":
      return "attention";
    case "running":
      return "ok";
    case "queued":
      return "progress";
    case "done":
      return "ended";
    case "failed":
    case "not_started":
      return "failed";
    case "declined":
    case "cancelled":
    case "paused":
      return "idle";
  }
}

export function subtaskStateLabel(state: SubtaskState): string {
  switch (state) {
    case "waiting_approval":
      return "等待批准";
    case "waiting_input":
      return "等待回复";
    case "queued":
      return "排队中";
    case "running":
      return "运行中";
    case "paused":
      return "已暂停";
    case "done":
      return "已完成";
    case "failed":
      return "失败";
    case "declined":
      return "已拒绝";
    case "not_started":
      return "没有启动";
    case "cancelled":
      return "已取消";
  }
}

export function dotBgColor(tone: TaskDotTone): string {
  switch (tone) {
    case "attention":
      return "var(--warning)";
    case "progress":
      return "var(--info-fg)";
    case "ok":
      return "var(--success)";
    case "failed":
      return "var(--danger)";
    case "idle":
      return "var(--description)";
    case "ended":
      return "var(--fill-strong)";
  }
}

export interface SharedTaskActionsProps {
  task: SubtaskItem;
  source: BosunDataSource;
  /** The request is listed separately and answered in the child session, so no answer controls are shown here. */
  answeredInChild?: boolean;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
}

/**
 * Shared working controls used by both `TaskBoard` list rows and `OrchestrationMapView` details pane
 * (`apps/client/src/ui/TaskActions.tsx`). Every button invokes real `BosunDataSource` methods.
 */
export function SharedTaskActions({ task, source, answeredInChild = false, onOpenThread, onOpenSubtask }: SharedTaskActionsProps) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [doing, setDoing] = useState<string | null>(null);
  const inFlight = useRef(false);
  const busy = doing !== null;
  const [error, setError] = useState<string | null>(null);

  const offline = source.connection() !== "connected";
  const targetOffline = task.machineOnline === false;
  const canStop = !offline && (task.state === "running" || task.state === "queued");
  const canRetry = !offline && canRetrySubtask(source, task);
  const canReopen = !offline && canReopenSubtask(source, task);

  const runAction = async (name: string, fn: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setDoing(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "没有成功，请重试。");
    } finally {
      inFlight.current = false;
      setDoing(null);
    }
  };
  const face = (name: string, label: string, working: string) =>
    doing === name ? working : label;

  return (
    <div className="bosun-task-actions" data-testid={`task-actions:${task.id}`}>
      {(targetOffline || task.childThreadId || canStop || canRetry || canReopen) && (
        <div className="bosun-task-actions__bar">
          {targetOffline && (
            <span data-testid={`task-offline:${task.id}`} className="badge badge--neutral">
              {task.machine} 离线
            </span>
          )}
          <div style={{ flex: 1 }} />
          {task.childThreadId && (
            <button
              type="button"
              data-testid={`task-child:${task.id}`}
              className="btn btn--ghost btn--sm"
              onClick={() => {
                if (onOpenSubtask) onOpenSubtask(task.parentThreadId, task);
                else onOpenThread(task.childThreadId!);
              }}
            >
              打开子会话
            </button>
          )}
          {canStop && (
            <ActionButton
              type="button"
              data-testid={`task-stop:${task.id}`}
              className="btn btn--secondary btn--sm"
              disabled={busy}
              onClick={() => runAction("stop", () => source.cancelSubtask(task.id))}
            >
              {task.state === "queued" ? face("stop", "取消", "正在取消…") : face("stop", "停止", "正在停止…")}
            </ActionButton>
          )}
          {canReopen && (
            <ActionButton
              type="button"
              data-testid={`task-reopen:${task.id}`}
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => runAction("reopen", () => reopenSubtask(source, task))}
            >
              {face("reopen", "重新打开", "正在重新打开…")}
            </ActionButton>
          )}
          {canRetry && retryCount(task) && <span className="bosun-task-actions__count tabular">{retryCount(task)}</span>}
          {canRetry && (
            <ActionButton
              type="button"
              data-testid={`task-retry:${task.id}`}
              className="btn btn--secondary btn--sm"
              busy={doing === "retry"}
              disabled={busy || targetOffline}
              onClick={() => setConfirming(true)}
            >
              {face("retry", "重试", "正在重试…")}
            </ActionButton>
          )}
        </div>
      )}

      {confirming && (
        <SubtaskRetryDialog
          source={source}
          task={task}
          available={canRetry && !targetOffline}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void runAction("retry", () => source.retrySubtask!(task.id));
          }}
        />
      )}

      {!offline && !answeredInChild && task.state === "waiting_approval" && (
        <div className="bosun-task-actions__decision">
          {task.pendingPrompt && (
            <div style={{ fontSize: 12.5, color: "var(--warning-fg)" }}>{task.pendingPrompt}</div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ActionButton
              type="button"
              data-testid={`task-approve:${task.id}`}
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => runAction("approve", () => source.approveSubtask(task.id, "approve_once"))}
            >
              {face("approve", "批准一次", "正在批准…")}
            </ActionButton>
            <ActionButton
              type="button"
              data-testid={`task-decline:${task.id}`}
              className="btn btn--secondary btn--sm"
              disabled={busy}
              onClick={() => runAction("decline", () => source.approveSubtask(task.id, "decline"))}
            >
              {face("decline", "拒绝", "正在拒绝…")}
            </ActionButton>
          </div>
        </div>
      )}

      {!offline && !answeredInChild && task.state === "waiting_input" && (
        <div className="bosun-task-actions__decision">
          {task.pendingPrompt && (
            <div style={{ fontSize: 12.5, color: "var(--warning-fg)" }}>{task.pendingPrompt}</div>
          )}
          {!replyOpen ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                data-testid={`task-reply-open:${task.id}`}
                className="btn btn--secondary btn--sm"
                onClick={() => setReplyOpen(true)}
              >
                回复子任务
              </button>
              <button
                type="button"
                data-testid={`task-answer:${task.id}`}
                className="btn btn--ghost btn--sm"
                onClick={() => onOpenThread(task.parentThreadId)}
              >
                去父会话回复
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="text"
                data-testid={`task-reply-input:${task.id}`}
                aria-label="回复子任务"
                placeholder="输入回复给该子任务的补充说明…"
                className="field"
                style={{ flex: 1, minHeight: 32, fontSize: 12.5 }}
                value={replyDraft}
                onChange={e => setReplyDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter" && replyDraft.trim()) {
                    e.preventDefault();
                    const text = replyDraft.trim();
                    void runAction("reply", async () => {
                      await source.replyToSubtask(task.id, text);
                      setReplyDraft("");
                      setReplyOpen(false);
                    });
                  }
                }}
              />
              <ActionButton
                type="button"
                data-testid={`task-reply-send:${task.id}`}
                className="btn btn--primary btn--sm"
                disabled={busy || !replyDraft.trim()}
                onClick={() => {
                  const text = replyDraft.trim();
                  if (!text) return;
                  return runAction("reply", async () => {
                    await source.replyToSubtask(task.id, text);
                    setReplyDraft("");
                    setReplyOpen(false);
                  });
                }}
              >
                {face("reply", "发送", "正在发送…")}
              </ActionButton>
            </div>
          )}
        </div>
      )}
      {error && (
        <div role="alert" data-testid={`task-action-error:${task.id}`} style={{ fontSize: 12, color: "var(--danger-fg)" }}>
          {error}
        </div>
      )}
    </div>
  );
}

// ---- Orchestration Graph Model (ported from `apps/client/src/data/orchestration-map.ts`) ----

interface LeadMapNode {
  kind: "lead";
  id: string;
  threadId: ThreadId;
  col: number;
  row: number;
  title: string;
  machineId: string;
  machineName: string;
  machineOs?: "macOS" | "Linux";
  runtime: string;
  model: string;
  needsYou: boolean;
  running: boolean;
  dot: TaskDotTone;
  stateLabel: string;
}

interface TaskMapNode {
  kind: "task";
  id: string;
  col: number;
  row: number;
  title: string;
  machineId: string;
  machineName: string;
  machineOs?: "macOS" | "Linux";
  runtime: string;
  needsYou: boolean;
  running: boolean;
  dot: TaskDotTone;
  stateLabel: string;
  task: SubtaskItem;
  dispatcher: string;
  after: string[];
  before: string[];
  unresolved: string[];
  cycle: boolean;
}

type MapNode = LeadMapNode | TaskMapNode;

interface MapEdge {
  id: string;
  kind: "dispatch" | "after";
  from: string;
  to: string;
  runningTarget: boolean;
}

/** Where a thread stands in the map: its orchestration, and its card there. */
export interface MapPlace { rootId: ThreadId; nodeId: string }

const leadNodeId = (rootId: ThreadId) => `lead:${rootId}`;
const taskNodeId = (task: SubtaskItem) => `task:${task.id}`;

/** Nothing for a thread that neither sent out tasks nor is one. */
export function mapPlaceOf(threadId: ThreadId, subtasks: readonly SubtaskItem[]): MapPlace | undefined {
  const taskOf = new Map(subtasks.flatMap(task => (task.childThreadId ? [[task.childThreadId, task] as const] : [])));
  const seen = new Set<ThreadId>();
  let rootId = threadId;
  for (let task = taskOf.get(rootId); task && !seen.has(rootId); task = taskOf.get(rootId)) {
    seen.add(rootId);
    rootId = task.parentThreadId;
  }
  if (!subtasks.some(task => task.parentThreadId === rootId)) return;
  const own = taskOf.get(threadId);
  return { rootId, nodeId: own ? taskNodeId(own) : leadNodeId(rootId) };
}

/** The task that `dependsOn` names, by its id or title, among the tasks of the same thread. */
export function dependencyOf<T extends SubtaskItem>(name: string, self: T, tasks: readonly T[]): T | undefined {
  const needle = name.trim().toLowerCase();
  return tasks.find(task => {
    const title = task.title.toLowerCase();
    return task.id !== self.id && (task.id.toLowerCase() === needle || title === needle || title.includes(needle));
  });
}

interface OrchestrationGraph {
  rootId: ThreadId;
  leadId: string;
  nodes: MapNode[];
  edges: MapEdge[];
  columns: number;
  rows: number;
  taskCount: number;
  machineCount: number;
  needsYou: number;
}

interface RootEntry {
  threadId: ThreadId;
  title: string;
  needsYou: boolean;
  running: boolean;
  taskCount: number;
}

function buildOrchestrationGraphs(
  threads: readonly ThreadSummary[],
  subtasks: readonly SubtaskItem[],
  source: BosunDataSource,
): { roots: RootEntry[]; byRoot: Map<ThreadId, OrchestrationGraph> } {
  const machines = source.machines();
  const machineById = new Map(machines.map(m => [m.id, m]));
  const machineByName = new Map(machines.map(m => [m.name, m]));
  const threadById = new Map(threads.map(t => [t.id, t]));

  const subtasksByParent = new Map<ThreadId, SubtaskItem[]>();
  for (const st of subtasks) {
    const list = subtasksByParent.get(st.parentThreadId) ?? [];
    list.push(st);
    subtasksByParent.set(st.parentThreadId, list);
  }

  const childThreadIds = new Set<ThreadId>(
    subtasks.map(s => s.childThreadId).filter((id): id is ThreadId => Boolean(id)),
  );

  // Root orchestrations are parent threads that dispatched at least one subtask and are not themselves a child in this set.
  const rootIds = [...subtasksByParent.keys()].filter(id => !childThreadIds.has(id));
  if (rootIds.length === 0 && subtasksByParent.size > 0) {
    rootIds.push(...subtasksByParent.keys());
  }

  const byRoot = new Map<ThreadId, OrchestrationGraph>();
  const roots: RootEntry[] = [];

  for (const rootId of rootIds) {
    const rootThread = threadById.get(rootId);
    const firstSub = subtasksByParent.get(rootId)?.[0];
    const leadId = leadNodeId(rootId);
    const leadMachineId = rootThread?.location.machineId ?? "";
    const leadMachine = machineById.get(leadMachineId);
    const leadNeedsYou = (rootThread?.waiting.length ?? 0) > 0;
    const leadRunning = Boolean(rootThread?.running);

    const leadNode: LeadMapNode = {
      kind: "lead",
      id: leadId,
      threadId: rootId,
      col: 0,
      row: 0,
      title: rootThread?.title ?? firstSub?.parentThreadTitle ?? "主会话",
      machineId: leadMachineId,
      machineName: rootThread?.location.machineName ?? leadMachine?.name ?? "主控机器",
      ...(leadMachine?.os ? { machineOs: leadMachine.os } : {}),
      runtime: rootThread?.location.runtime ?? "",
      model: rootThread?.location.model ?? "",
      needsYou: leadNeedsYou,
      running: leadRunning,
      dot: leadNeedsYou ? "attention" : leadRunning ? "ok" : "ended",
      stateLabel: leadNeedsYou ? "等你处理" : leadRunning ? "运行中" : "空闲",
    };

    const taskNodes = new Map<string, TaskMapNode>();
    const childrenByDispatcher = new Map<string, TaskMapNode[]>();
    const seenThreads = new Set<ThreadId>([rootId]);
    const queue: { dispatcher: string; threadId: ThreadId }[] = [{ dispatcher: leadId, threadId: rootId }];

    while (queue.length > 0) {
      const { dispatcher, threadId } = queue.shift()!;
      const items = [...(subtasksByParent.get(threadId) ?? [])].sort((a, b) => a.ts - b.ts);
      const list: TaskMapNode[] = [];
      for (const st of items) {
        const nodeId = taskNodeId(st);
        if (taskNodes.has(nodeId)) continue;
        const m = (st.machineId ? machineById.get(st.machineId) : undefined) ?? machineByName.get(st.machine);
        const needsYou = st.state === "waiting_approval" || st.state === "waiting_input";
        const node: TaskMapNode = {
          kind: "task",
          id: nodeId,
          col: 1,
          row: 0,
          title: st.title,
          machineId: st.machineId ?? m?.id ?? st.machine,
          machineName: m?.name ?? st.machine,
          ...(m?.os ? { machineOs: m.os } : {}),
          runtime: st.runtime,
          needsYou,
          running: st.state === "running",
          dot: subtaskDotTone(st.state),
          stateLabel: subtaskStateLabel(st.state),
          task: st,
          dispatcher,
          after: [],
          before: [],
          unresolved: [],
          cycle: false,
        };
        taskNodes.set(nodeId, node);
        list.push(node);
        if (st.childThreadId && subtasksByParent.has(st.childThreadId) && !seenThreads.has(st.childThreadId)) {
          seenThreads.add(st.childThreadId);
          queue.push({ dispatcher: nodeId, threadId: st.childThreadId });
        }
      }
      if (list.length > 0) childrenByDispatcher.set(dispatcher, list);
    }

    const edges: MapEdge[] = [];
    const incomingByNode = new Map<string, string[]>();

    for (const [dispatcher, list] of childrenByDispatcher) {
      const tasks = list.map(node => node.task);
      const depMap = new Map<string, TaskMapNode[]>();
      for (const node of list) {
        const resolved: TaskMapNode[] = [];
        for (const dep of node.task.dependsOn ?? []) {
          const task = dependencyOf(dep, node.task, tasks);
          const hit = task && taskNodes.get(taskNodeId(task));
          if (hit) {
            if (!resolved.includes(hit)) resolved.push(hit);
          } else {
            node.unresolved.push(dep);
          }
        }
        depMap.set(node.id, resolved);
      }

      // Detect cycles cleanly
      const visiting = new Set<string>();
      const visited = new Set<string>();
      const markCycle = (id: string): boolean => {
        if (visiting.has(id)) return true;
        if (visited.has(id)) return false;
        visiting.add(id);
        let inCycle = false;
        for (const dep of depMap.get(id) ?? []) {
          if (markCycle(dep.id)) inCycle = true;
        }
        visiting.delete(id);
        visited.add(id);
        if (inCycle) taskNodes.get(id)!.cycle = true;
        return inCycle;
      };
      for (const node of list) markCycle(node.id);

      for (const node of list) {
        const sources = node.cycle ? [] : depMap.get(node.id) ?? [];
        if (sources.length === 0) {
          edges.push({
            id: `dispatch:${dispatcher}->${node.id}`,
            kind: "dispatch",
            from: dispatcher,
            to: node.id,
            runningTarget: node.running,
          });
          incomingByNode.set(node.id, [dispatcher]);
        } else {
          const srcIds: string[] = [];
          for (const src of sources) {
            edges.push({
              id: `after:${src.id}->${node.id}`,
              kind: "after",
              from: src.id,
              to: node.id,
              runningTarget: node.running,
            });
            node.after.push(src.id);
            src.before.push(node.id);
            srcIds.push(src.id);
          }
          incomingByNode.set(node.id, srcIds);
        }
      }
    }

    // Assign topological columns left to right
    const allNodes: MapNode[] = [leadNode, ...taskNodes.values()];
    const nodeById = new Map(allNodes.map(n => [n.id, n]));
    const colMemo = new Map<string, number>([[leadId, 0]]);
    const computeCol = (id: string, stack = new Set<string>()): number => {
      if (colMemo.has(id)) return colMemo.get(id)!;
      if (stack.has(id)) return 1;
      stack.add(id);
      const srcs = incomingByNode.get(id) ?? [leadId];
      let maxCol = 0;
      for (const sId of srcs) {
        maxCol = Math.max(maxCol, computeCol(sId, stack));
      }
      const c = maxCol + 1;
      colMemo.set(id, c);
      return c;
    };
    for (const n of allNodes) {
      n.col = computeCol(n.id);
    }

    // Assign tidy rows per column (top to bottom) and vertically center column 0 lead
    const byCol = new Map<number, MapNode[]>();
    let maxCol = 0;
    for (const n of allNodes) {
      maxCol = Math.max(maxCol, n.col);
      const colList = byCol.get(n.col) ?? [];
      colList.push(n);
      byCol.set(n.col, colList);
    }
    let maxRows = 1;
    for (const [col, colNodes] of byCol) {
      if (col === 0) continue;
      colNodes.forEach((n, idx) => {
        n.row = idx;
      });
      maxRows = Math.max(maxRows, colNodes.length);
    }
    leadNode.row = Math.max(0, (maxRows - 1) / 2);

    const uniqueMachines = new Set(allNodes.map(n => n.machineName).filter(Boolean));
    const needsYouCount = allNodes.filter(n => n.needsYou).length;
    const anyRunning = allNodes.some(n => n.running);

    const graph: OrchestrationGraph = {
      rootId,
      leadId,
      nodes: [...allNodes].sort((a, b) => a.col - b.col || a.row - b.row),
      edges,
      columns: maxCol + 1,
      rows: maxRows,
      taskCount: taskNodes.size,
      machineCount: uniqueMachines.size,
      needsYou: needsYouCount,
    };
    byRoot.set(rootId, graph);
    roots.push({
      threadId: rootId,
      title: leadNode.title,
      needsYou: needsYouCount > 0,
      running: anyRunning,
      taskCount: taskNodes.size,
    });
    // Reference nodeById to avoid unused warning
    void nodeById;
  }

  roots.sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || Number(b.running) - Number(a.running));
  return { roots, byRoot };
}

function pathOfNode(graph: OrchestrationGraph, nodeId: string): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>([nodeId]);
  const edges = new Set<string>();

  // Walk upstream
  const up = [nodeId];
  while (up.length > 0) {
    const cur = up.pop()!;
    for (const e of graph.edges) {
      if (e.to === cur && !edges.has(e.id)) {
        edges.add(e.id);
        if (!nodes.has(e.from)) {
          nodes.add(e.from);
          up.push(e.from);
        }
      }
    }
  }

  // Walk downstream
  const down = [nodeId];
  while (down.length > 0) {
    const cur = down.pop()!;
    for (const e of graph.edges) {
      if (e.from === cur && !edges.has(e.id)) {
        edges.add(e.id);
        if (!nodes.has(e.to)) {
          nodes.add(e.to);
          down.push(e.to);
        }
      }
    }
  }

  return { nodes, edges };
}

function tileLeft(col: number): number {
  return PAD + col * (TILE_W + COL_GAP);
}

function tileTop(row: number): number {
  return PAD + row * (TILE_H + ROW_GAP);
}

/** Presses the view that is not shown now. Nothing where no task view is on the screen. */
export const otherTaskView = () => document.querySelector<HTMLButtonElement>('[data-testid="task-view-switch"] [aria-checked="false"]');

export function TaskViewSwitch({
  view,
  onChange,
}: {
  view: TaskBoardViewMode;
  onChange: (next: TaskBoardViewMode) => void;
}) {
  return (
    <div data-testid="task-view-switch" style={{ flexShrink: 0 }}>
      <DesktopSegGroup<TaskBoardViewMode>
        label="任务视图"
        testId="task-view-seg"
        value={view}
        options={[
          { id: "list", label: "列表", testId: "task-view-list" },
          { id: "map", label: "编排图", testId: "task-view-map" },
        ]}
        onChange={onChange}
      />
    </div>
  );
}

/**
 * Exact desktop port of `apps/client/src/ui/OrchestrationMap.tsx`:
 * Left-to-right parent dispatch & dependency graph + 320px right details pane with shared actions.
 */
export function OrchestrationMapView({
  source,
  focus,
  view,
  onViewChange,
  canOrchestrate,
  orchestrateDisabledReason,
  onOrchestrate,
  onOpenThread,
  onOpenSubtask,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  /** Shows this card. A new object shows it again. */
  focus?: MapPlace | null;
  view: TaskBoardViewMode;
  onViewChange: (next: TaskBoardViewMode) => void;
  canOrchestrate: boolean;
  orchestrateDisabledReason?: string;
  onOrchestrate: () => void;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenMachineSettings?: () => void;
  onOpenConnectMachine?: () => void;
}) {
  const machines = source.machines();
  const threads = source.threads();
  const subtasks = source.subtasks();
  const offline = source.connection() !== "connected";
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setNarrow(el.clientWidth > 0 && el.clientWidth < NARROW_MAP_BREAKPOINT);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { roots, byRoot } = useMemo(
    () => buildOrchestrationGraphs(threads, subtasks, source),
    [threads, subtasks, source],
  );

  const [chosenRootId, setChosenRootId] = useState<ThreadId | null>(null);
  const [chosenNodeId, setChosenNodeId] = useState<string | null>(null);
  useEffect(() => {
    if (!focus) return;
    setChosenRootId(focus.rootId);
    setChosenNodeId(focus.nodeId);
  }, [focus]);

  const activeRootId =
    chosenRootId && byRoot.has(chosenRootId) ? chosenRootId : roots[0]?.threadId ?? null;
  const graph = activeRootId ? byRoot.get(activeRootId) ?? null : null;

  const selectedNodeId = useMemo(() => {
    if (!graph) return null;
    if (chosenNodeId && graph.nodes.some(n => n.id === chosenNodeId)) return chosenNodeId;
    const attentionNode = graph.nodes.find(n => n.kind === "task" && n.needsYou);
    const runningNode = graph.nodes.find(n => n.kind === "task" && n.running);
    return attentionNode?.id ?? runningNode?.id ?? graph.nodes[1]?.id ?? graph.leadId;
  }, [graph, chosenNodeId]);

  const activePath = useMemo(() => {
    if (!graph || !selectedNodeId) return { nodes: new Set<string>(), edges: new Set<string>() };
    return pathOfNode(graph, selectedNodeId);
  }, [graph, selectedNodeId]);

  const selectedNode = graph?.nodes.find(n => n.id === selectedNodeId) ?? null;

  // A graph wider than the page scrolls, and the card that the details are about stays in sight.
  const scroll = useRef<HTMLDivElement>(null);
  const place = selectedNode && `${selectedNode.id}:${selectedNode.col}:${selectedNode.row}`;
  useEffect(() => {
    const view = scroll.current;
    if (!view || !selectedNode) return;
    const nearest = (from: number, to: number, start: number, size: number) => (to > start + size ? to - size : from < start ? from : start);
    const left = tileLeft(selectedNode.col) - TILE_MARGIN;
    const top = tileTop(selectedNode.row) - TILE_MARGIN;
    view.scrollLeft = nearest(left, left + TILE_W + 2 * TILE_MARGIN, view.scrollLeft, view.clientWidth);
    view.scrollTop = nearest(top, top + TILE_H + 2 * TILE_MARGIN, view.scrollTop, view.clientHeight);
    // The position in the graph is what matters, not each new graph object.
  }, [place, narrow]);
  const nodeById = useMemo(
    () => new Map((graph?.nodes ?? []).map(n => [n.id, n])),
    [graph],
  );

  const contentW = graph ? PAD * 2 + graph.columns * TILE_W + Math.max(0, graph.columns - 1) * COL_GAP : 400;
  const contentH = graph ? PAD * 2 + graph.rows * TILE_H + Math.max(0, graph.rows - 1) * ROW_GAP : 240;

  const handleTileKeyDown = (e: React.KeyboardEvent, node: MapNode) => {
    if (!graph) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const sameCol = graph.nodes.filter(n => n.col === node.col).sort((a, b) => a.row - b.row);
    const colIdx = sameCol.findIndex(n => n.id === node.id);
    if (e.key === "ArrowUp" && colIdx > 0) {
      setChosenNodeId(sameCol[colIdx - 1]!.id);
    } else if (e.key === "ArrowDown" && colIdx >= 0 && colIdx < sameCol.length - 1) {
      setChosenNodeId(sameCol[colIdx + 1]!.id);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const targetCol = e.key === "ArrowLeft" ? node.col - 1 : node.col + 1;
      const candidates = graph.nodes.filter(n => n.col === targetCol);
      if (candidates.length > 0) {
        candidates.sort((a, b) => Math.abs(a.row - node.row) - Math.abs(b.row - node.row));
        setChosenNodeId(candidates[0]!.id);
      }
    }
  };

  const renderNodeList = (testId: string, heading: string, ids: readonly string[], extra?: readonly string[]) => {
    const items = ids.map(id => nodeById.get(id)).filter((n): n is MapNode => Boolean(n));
    if (items.length === 0 && (!extra || extra.length === 0)) return null;
    return (
      <div data-testid={testId} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ fontSize: 12, fontWeight: 500, color: "var(--subtitle)" }}>{heading}</div>
        {items.map(n => (
          <button
            key={n.id}
            type="button"
            data-testid={`${testId}:${n.id}`}
            className="bosun-map-rel-btn"
            onClick={() => setChosenNodeId(n.id)}
          >
            <span className="status-dot" style={{ background: dotBgColor(n.dot) }} />
            <span className="truncate" style={{ flex: 1, fontSize: 13, color: "var(--body)" }}>
              {n.title}
            </span>
            <span style={{ fontSize: 12, color: "var(--description)", flexShrink: 0 }}>{n.stateLabel}</span>
          </button>
        ))}
        {(extra ?? []).map(t => (
          <div key={t} style={{ fontSize: 12.5, color: "var(--description)" }}>
            {t}（不在此编排中）
          </div>
        ))}
      </div>
    );
  };

  return (
    <div ref={containerRef} className="bosun-task-map-view" data-testid="task-map-view">
      {/* Header (`OrchestrationMap.tsx:124-179`) */}
      <div className="bosun-task-map-header-wrap">
        <div className="bosun-task-page-title-row">
          <h1 className="bosun-task-page-title">任务</h1>
          <button
            type="button"
            data-testid="task-map-orchestrate"
            className="btn btn--primary btn--sm"
            style={{ minHeight: 32, padding: "0 12px" }}
            disabled={!canOrchestrate}
            title={orchestrateDisabledReason}
            onClick={onOrchestrate}
          >
            <Plus size={14} strokeWidth={2} />
            <span>编排任务</span>
          </button>
          <TaskViewSwitch view={view} onChange={onViewChange} />
        </div>

        {graph && (
          <div data-testid="task-map-header" className="bosun-task-map-summary">
            <span className="truncate" style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>
              {graph.nodes[0]?.title}
            </span>
            <span data-testid="task-map-counts" className="tabular" style={{ fontSize: 13.5, color: "var(--description)", flexShrink: 0 }}>
              {graph.taskCount} 个任务 · {graph.machineCount} 台机器
            </span>
            {graph.needsYou > 0 && (
              <span data-testid="task-map-needs-you" className="badge badge--warning tabular">
                需要你 {graph.needsYou}
              </span>
            )}
          </div>
        )}

        {offline && (
          <div data-testid="task-board-offline" style={{ fontSize: 13.5, color: "var(--description)" }}>
            已离线。显示的是上次同步的任务，重新连接后更新。
          </div>
        )}

        {roots.length > 1 && (
          <div role="radiogroup" aria-label="编排" data-testid="task-map-roots" className="bosun-map-roots">
            {roots.map(root => {
              const active = root.threadId === activeRootId;
              return (
                <button
                  key={root.threadId}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`task-map-root:${root.threadId}`}
                  className={`bosun-map-root-btn${active ? " bosun-map-root-btn--active" : ""}`}
                  onClick={() => {
                    setChosenRootId(root.threadId);
                    setChosenNodeId(null);
                  }}
                >
                  {(root.needsYou || root.running) && (
                    <span
                      className="status-dot"
                      style={{ background: root.needsYou ? "var(--warning)" : "var(--success)" }}
                    />
                  )}
                  <span className="truncate" style={{ maxWidth: 220 }}>{root.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Body: Left-to-right Graph + Right 320px Details Pane */}
      {!graph ? (
        <div data-testid="task-map-empty" className="bosun-task-empty">
          <div>
            {machines.length === 0
              ? "还没有已连接的机器，连接机器后即可发起跨机器任务编排。"
              : !offline && !canOrchestrate
                ? "当前没有在线且已登记项目的机器，暂无法发起编排。"
                : "还没有跨机器任务。派发后会显示在这里。"}
          </div>
          {!canOrchestrate && !offline && (machines.length === 0 ? (onOpenConnectMachine ?? onOpenMachineSettings) : onOpenMachineSettings) && (
            <button
              type="button"
              data-testid="tasks-connect-machine-btn"
              className="btn btn--secondary btn--sm"
              style={{ marginTop: 12, minHeight: 32, padding: "0 14px" }}
              onClick={machines.length === 0 ? (onOpenConnectMachine ?? onOpenMachineSettings) : onOpenMachineSettings}
            >
              {machines.length === 0 ? "连接机器" : "查看机器设置"}
            </button>
          )}
        </div>
      ) : (
        <div className={`bosun-task-map-split${narrow ? " bosun-task-map-split--narrow" : ""}`}>
          <div ref={scroll} className="bosun-task-map-canvas-scroll" data-testid="task-map-scroll">
            <div
              className="bosun-task-map-stage"
              data-testid="task-map"
              role="group"
              aria-label="编排图"
              style={{ width: contentW, height: contentH }}
            >
              {/* SVG Cubic Bezier Edges behind fixed-size tiles */}
              <svg
                className="bosun-task-map-edges"
                data-testid="task-map-edges"
                width={contentW}
                height={contentH}
                aria-hidden="true"
              >
                {graph.edges.map(edge => {
                  const from = nodeById.get(edge.from);
                  const to = nodeById.get(edge.to);
                  if (!from || !to) return null;
                  const x1 = tileLeft(from.col) + TILE_W;
                  const y1 = tileTop(from.row) + TILE_H / 2;
                  const x2 = tileLeft(to.col);
                  const y2 = tileTop(to.row) + TILE_H / 2;
                  const c = Math.max(24, (x2 - x1) / 2);
                  const d = `M ${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}`;
                  const lit = activePath.edges.has(edge.id);
                  return (
                    <g key={edge.id}>
                      <path
                        d={d}
                        fill="none"
                        stroke={lit ? "var(--ring)" : "var(--helper)"}
                        strokeWidth={lit ? 2 : 1.25}
                        strokeDasharray={edge.kind === "after" ? "5 4" : undefined}
                        opacity={lit ? 0.95 : 0.65}
                      />
                      {lit && edge.runningTarget && (
                        <path
                          d={d}
                          fill="none"
                          stroke="var(--ring)"
                          strokeWidth={3.5}
                          strokeLinecap="round"
                          strokeDasharray="14 220"
                          className="bosun-edge-pulse"
                          opacity={0.55}
                        />
                      )}
                    </g>
                  );
                })}
              </svg>

              {/* Positioned 220x84 Tiles */}
              {graph.nodes.map(node => {
                const selected = node.id === selectedNodeId;
                const lit = activePath.nodes.has(node.id);
                const attemptText =
                  node.kind === "task" && (node.task.attempt ?? 0) > 1 ? `第 ${node.task.attempt} 次` : "";
                const offlineText =
                  node.kind === "task" && node.task.machineOnline === false ? `${node.machineName} 离线` : "";
                const handle = node.kind === "lead" ? `lead:${node.threadId}` : node.task.id;

                return (
                  <button
                    key={node.id}
                    type="button"
                    data-testid={`task-map-node:${handle}`}
                    aria-pressed={selected}
                    className={`bosun-map-tile${selected ? " bosun-map-tile--selected" : lit ? " bosun-map-tile--lit" : ""}`}
                    style={{
                      left: tileLeft(node.col),
                      top: tileTop(node.row),
                      width: TILE_W,
                      height: TILE_H,
                    }}
                    onClick={() => setChosenNodeId(node.id)}
                    onKeyDown={e => handleTileKeyDown(e, node)}
                  >
                    <div className="bosun-map-tile__row">
                      <span className="truncate bosun-map-tile__title">{node.title}</span>
                      {node.needsYou && (
                        <span className="badge badge--warning" style={{ height: 18, padding: "0 5px", fontSize: 10.5 }}>
                          需要你
                        </span>
                      )}
                    </div>
                    <div className="bosun-map-tile__row">
                      <span className="bosun-map-tile__machine">
                        {node.machineOs === "Linux" ? (
                          <Server size={10} strokeWidth={1.8} style={{ flexShrink: 0 }} />
                        ) : (
                          <Monitor size={10} strokeWidth={1.8} style={{ flexShrink: 0 }} />
                        )}
                        <span className="truncate">{node.machineName}</span>
                      </span>
                      {node.runtime && (
                        <span className="bosun-map-tile__runtime">
                          <RuntimeLogo runtime={node.runtime} size={11} />
                          <span className="truncate">{node.runtime}</span>
                        </span>
                      )}
                    </div>
                    <div className="bosun-map-tile__row">
                      <span className="status-dot" style={{ background: dotBgColor(node.dot) }} />
                      <span className="truncate" style={{ fontSize: 12, color: "var(--body)" }}>
                        {[node.stateLabel, attemptText].filter(Boolean).join(" · ")}
                      </span>
                      {offlineText && (
                        <span style={{ fontSize: 11.5, color: "var(--description)", flexShrink: 0 }}>
                          · {offlineText}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right 320px Details Pane (`OrchestrationMap.tsx:193-200, 392-475`) */}
          <aside className="bosun-task-map-details" data-testid="task-map-details-pane">
            {selectedNode && (
              <div
                className="scroll-body bosun-task-map-details__inner"
                data-testid={`task-map-details:${selectedNode.kind === "lead" ? `lead:${selectedNode.threadId}` : selectedNode.task.id}`}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div data-testid="task-map-details-title" style={{ fontSize: 16, fontWeight: 500, lineHeight: "22px", color: "var(--title)" }}>
                    {selectedNode.title}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="status-dot" style={{ background: dotBgColor(selectedNode.dot) }} />
                    <span data-testid="task-map-details-state" style={{ fontSize: 13.5, color: "var(--body)" }}>
                      {selectedNode.stateLabel}
                    </span>
                    {selectedNode.needsYou && <span className="badge badge--warning">需要你</span>}
                  </div>
                  <div data-testid="task-map-details-where" style={{ fontSize: 12, color: "var(--description)" }}>
                    {[
                      selectedNode.machineName,
                      selectedNode.runtime,
                      selectedNode.kind === "lead" ? selectedNode.model : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {selectedNode.kind === "task" && (selectedNode.task.attempt ?? 0) > 1 && (
                    <div style={{ fontSize: 12, color: "var(--description)" }}>
                      第 {selectedNode.task.attempt} 次尝试
                    </div>
                  )}
                </div>

                {selectedNode.kind === "task" && (selectedNode.task.currentAction || selectedNode.task.summary) && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <div data-testid="task-map-details-latest" style={{ fontSize: 13, color: "var(--subtitle)", lineHeight: 1.5 }}>
                      <MarkdownBody markdown={selectedNode.task.currentAction ?? selectedNode.task.summary} size="card" />
                    </div>
                    <div className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                      更新于 {formatRelativeTime(selectedNode.task.updatedAt)}
                    </div>
                  </div>
                )}

                {selectedNode.kind === "task" && selectedNode.task.blockingReason && (
                  <div style={{ fontSize: 12.5, color: "var(--warning-fg)", lineHeight: 1.5 }}>
                    {selectedNode.task.blockingReason}
                  </div>
                )}

                {selectedNode.kind === "task" && selectedNode.cycle && (
                  <div style={{ fontSize: 12, color: "var(--warning-fg)" }}>依赖成环，按派发画出。</div>
                )}

                {selectedNode.kind === "task" ? (
                  <>
                    {renderNodeList("task-map-after", "依赖", selectedNode.after, selectedNode.unresolved)}
                    {renderNodeList("task-map-before", "之后", selectedNode.before)}
                    {renderNodeList("task-map-from", "派发自", [selectedNode.dispatcher])}
                  </>
                ) : (
                  renderNodeList(
                    "task-map-dispatched",
                    "派出",
                    graph.edges.filter(e => e.from === selectedNode.id && e.kind === "dispatch").map(e => e.to),
                  )
                )}

                <div data-testid="task-map-actions" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      data-testid={selectedNode.kind === "lead" ? "task-map-open-lead" : "task-map-open"}
                      className="btn btn--secondary btn--sm"
                      style={{ minHeight: 30, padding: "0 12px" }}
                      onClick={() =>
                        onOpenThread(
                          selectedNode.kind === "lead"
                            ? selectedNode.threadId
                            : selectedNode.task.parentThreadId,
                        )
                      }
                    >
                      打开会话
                    </button>
                  </div>
                  {selectedNode.kind === "task" && (
                    <SharedTaskActions
                      task={selectedNode.task}
                      source={source}
                      onOpenThread={onOpenThread}
                      {...(onOpenSubtask ? { onOpenSubtask } : {})}
                    />
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
