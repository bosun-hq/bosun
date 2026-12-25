import React, { useEffect, useMemo, useRef } from "react";
import { ExternalLink } from "lucide-react";
import {
  formatBytes,
  isThreadHandedOver,
  type ArtifactItem,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type ThreadSnapshot,
  type UnifiedFileDiff,
} from "@bosun/client-core";
import type { PanelKind, PanelTab } from "../state/right-panel.ts";
import type { Terminals } from "../state/terminals.ts";
import { ArtifactKindGlyph } from "./ArtifactPreviewPane.tsx";
import { DiffView } from "./DiffView.tsx";
import { ActionButton } from "./kit.tsx";
import { subtaskStateLabel } from "./OrchestrationMapView.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { TerminalUnavailable, TerminalView } from "./TerminalPanel.tsx";
import { WorkspaceChangesSection } from "./WorkspaceChanges.tsx";

/** The thread that the panel stands beside, and what its views can do. */
export interface PanelContext {
  /** Without it, only the edits that the thread recorded are listed. */
  source?: BosunDataSource;
  snapshot: ThreadSnapshot;
  subtasks: readonly SubtaskItem[];
  /** The keys of the open tabs. */
  openTabs: readonly string[];
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenArtifact?: (threadId: ThreadId, artifactId: string) => void;
  onOpenArtifactExternal?: (threadId: ThreadId, artifactId: string) => Promise<void> | void;
  terminals?: Terminals;
}

/**
 * A view fills the panel under its tabs and scrolls by itself. `tab` is a new object each time something asks for the view,
 * so an effect on it runs again when the same file is asked for twice.
 */
export type PanelViewProps<K extends PanelKind> = PanelContext & { tab: Extract<PanelTab, { kind: K }>; onClose: () => void };

/** A view that 打开面板 can open. */
export interface PanelView<K extends PanelKind = PanelKind> {
  kind: K;
  label: string;
  /** Its icon in `assets/icons`. */
  icon: string;
  /** Opens the view while 打开面板 shows. */
  shortcut: string;
  /** Whether this thread has it now. A view that is not available is not offered. */
  available: (context: PanelContext) => boolean;
  count?: (context: PanelContext) => number;
  open: (context: PanelContext) => Extract<PanelTab, { kind: K }>;
  View: React.ComponentType<PanelViewProps<K>>;
}

const artifactsOf = (snapshot: ThreadSnapshot) => snapshot.items.filter((i): i is ArtifactItem => i.kind === "artifact");

/** The latest edit of each file, and the changed files that no edit is known for. */
function changesOf(snapshot: ThreadSnapshot) {
  const byPath = new Map<string, UnifiedFileDiff>();
  const put = (diff: UnifiedFileDiff | undefined) => {
    if (!diff?.path) return;
    byPath.delete(diff.path);
    byPath.set(diff.path, diff);
  };
  snapshot.fileDiffs?.forEach(put);
  if (byPath.size === 0) {
    for (const item of snapshot.items) {
      if (item.kind === "tool_run") {
        for (const step of item.steps) if (step.status !== "failed" && step.status !== "interrupted") put(step.diff);
      } else if (item.kind === "approval" && item.state === "pending") {
        item.diffs?.forEach(put);
      }
    }
  }
  return { diffs: [...byPath.values()], extraChangedFiles: (snapshot.changedFiles ?? []).filter(path => path && !byPath.has(path)) };
}

function DiffPanel({ source, snapshot, tab }: PanelViewProps<"diff">) {
  const { diffs, extraChangedFiles } = useMemo(() => changesOf(snapshot), [snapshot]);
  const totalChangedCount = diffs.length + extraChangedFiles.length;
  const canNote = !isThreadHandedOver(snapshot.summary) && !snapshot.summary.location.machineRemoved;
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tab.path || !body.current) return;
    const file = [...body.current.querySelectorAll<HTMLElement>("[data-panel-file]")].find(entry => entry.dataset.panelFile === tab.path);
    if (file) body.current.scrollTop = file.offsetTop - body.current.offsetTop;
  }, [tab]);
  return (
    <div ref={body} className="bosun-split-pane__body">
      {totalChangedCount > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {diffs.map(d => (
            <DiffView key={d.path} diff={d} {...(canNote ? { notesFor: snapshot.summary.id } : {})} />
          ))}
          {extraChangedFiles.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {extraChangedFiles.map(path => (
                <div
                  key={path}
                  data-panel-file={path}
                  data-testid={`split-changed-file:${path}`}
                  className="mono"
                  style={{ fontSize: 12, padding: "6px 8px", borderRadius: 8, background: "var(--fill-weak)" }}
                >
                  {path}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
          本线程还没有用编辑工具改过文件。
        </div>
      )}
      {source && <WorkspaceChangesSection key={snapshot.summary.id} source={source} thread={snapshot.summary} />}
    </div>
  );
}

function SubtasksPanel({ snapshot, subtasks, openTabs, onOpenSubtask }: PanelViewProps<"subtasks">) {
  return (
    <div className="bosun-split-pane__body">
      {subtasks.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
          本线程尚无派发子任务。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {subtasks.map(sub => {
            const isOpenChild = Boolean(sub.childThreadId && openTabs.includes(`child:${sub.childThreadId}`));
            return (
              <button
                key={sub.id}
                type="button"
                data-testid={`split-subtask-open:${sub.id}`}
                className={`bosun-split-subtask-row${isOpenChild ? " bosun-split-subtask-row--open" : ""}`}
                onClick={() => onOpenSubtask?.(snapshot.summary.id, sub)}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <RuntimeLogo runtime={sub.runtime} size={13} />
                    <span className="truncate" style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>
                      {sub.title}
                    </span>
                  </span>
                  <span className="badge badge--neutral">{subtaskStateLabel(sub.state)}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", marginTop: 4 }}>
                  <span className="truncate" style={{ fontSize: 12, color: "var(--description)" }}>
                    {sub.machine} · {sub.runtime}
                  </span>
                  <span style={{ fontSize: 11.5, color: sub.childThreadId ? "var(--info-fg)" : "var(--helper)", flexShrink: 0 }}>
                    {isOpenChild ? "已在右侧打开" : sub.childThreadId ? "打开子会话" : "暂未同步"}
                  </span>
                </div>
                {sub.summary && (
                  <div style={{ fontSize: 12, color: "var(--subtitle)", marginTop: 4, textAlign: "left" }}>
                    {sub.summary}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ArtifactsPanel({ snapshot, openTabs, onOpenArtifact, onOpenArtifactExternal }: PanelViewProps<"artifacts">) {
  const artifacts = artifactsOf(snapshot);
  return (
    <div className="bosun-split-pane__body">
      {artifacts.length === 0 && <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>本线程还没有产物。</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {artifacts.map(art => {
          if (art.state === "deleted") {
            return (
              <div
                key={art.id}
                data-testid={`split-artifact-deleted:${art.id}`}
                className="bosun-split-artifact-row bosun-split-artifact-row--deleted"
              >
                <span className="bosun-split-artifact-row__glyph">
                  <ArtifactKindGlyph kind={art.artifactKind} size={14} />
                </span>
                <div className="bosun-split-artifact-row__info">
                  <div className="truncate bosun-split-artifact-row__title">{art.title}</div>
                  <div className="bosun-split-artifact-row__meta">已删除</div>
                </div>
              </div>
            );
          }
          const isOpenArtifact = openTabs.includes(`artifact:${art.id}`);
          return (
            <div
              key={art.id}
              className={`bosun-split-artifact-row${isOpenArtifact ? " bosun-split-artifact-row--open" : ""}`}
            >
              <button
                type="button"
                data-testid={`split-artifact-open:${art.id}`}
                className="bosun-split-artifact-row__main"
                onClick={() => onOpenArtifact?.(snapshot.summary.id, art.id)}
              >
                <span className="bosun-split-artifact-row__glyph">
                  <ArtifactKindGlyph kind={art.artifactKind} size={14} />
                </span>
                <div className="bosun-split-artifact-row__info">
                  <div className="truncate bosun-split-artifact-row__title">{art.title}</div>
                  <div className="tabular bosun-split-artifact-row__meta">
                    v{art.version} · {formatBytes(art.bytes)} · {art.artifactKind.toUpperCase()}
                  </div>
                </div>
                <span className="bosun-split-artifact-row__status">
                  {isOpenArtifact ? "已在右侧打开" : "预览"}
                </span>
              </button>
              {onOpenArtifactExternal && (
                <ActionButton
                  type="button"
                  data-testid={`split-artifact-external:${art.id}`}
                  className="bosun-chrome-icon-btn"
                  aria-label={`在系统浏览器打开 ${art.title}`}
                  title="在系统浏览器打开"
                  onClick={() => onOpenArtifactExternal(snapshot.summary.id, art.id)}
                >
                  <ExternalLink size={13} strokeWidth={1.8} />
                </ActionButton>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TerminalTab({ terminals, snapshot, onClose }: PanelViewProps<"terminal">) {
  const tabs = terminals?.of(snapshot.summary);
  return tabs
    ? <TerminalView tabs={tabs} onClose={onClose} />
    : <div className="terminal terminal--empty"><TerminalUnavailable terminals={terminals} snapshot={snapshot} /></div>;
}

const view = <K extends PanelKind>(entry: PanelView<K>) => entry as unknown as PanelView;

/** The views of 打开面板, in its order. A new view is one more entry. */
export const PANEL_VIEWS: readonly PanelView[] = [
  view({
    kind: "terminal",
    label: "终端",
    icon: "terminal-prompt",
    shortcut: "t",
    available: ({ terminals, snapshot }) => terminals?.offered(snapshot.summary) ?? false,
    open: () => ({ kind: "terminal" }),
    View: TerminalTab,
  }),
  view({
    kind: "diff",
    label: "差异",
    icon: "diff",
    shortcut: "d",
    available: () => true,
    count: ({ snapshot }) => {
      const { diffs, extraChangedFiles } = changesOf(snapshot);
      return diffs.length + extraChangedFiles.length;
    },
    open: ({ snapshot }) => ({ kind: "diff", threadId: snapshot.summary.id }),
    View: DiffPanel,
  }),
  view({
    kind: "subtasks",
    label: "子任务",
    icon: "branch",
    shortcut: "s",
    available: ({ subtasks }) => subtasks.length > 0,
    count: ({ subtasks }) => subtasks.length,
    open: () => ({ kind: "subtasks" }),
    View: SubtasksPanel,
  }),
  view({
    kind: "artifacts",
    label: "产物",
    icon: "notebook",
    shortcut: "a",
    available: ({ snapshot }) => artifactsOf(snapshot).length > 0,
    count: ({ snapshot }) => artifactsOf(snapshot).length,
    open: () => ({ kind: "artifacts" }),
    View: ArtifactsPanel,
  }),
];
