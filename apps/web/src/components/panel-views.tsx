import React, { useEffect, useMemo, useRef } from "react";
import { ExternalLink } from "lucide-react";
import {
  formatBytes,
  github,
  isThreadHandedOver,
  type ArtifactItem,
  type BosunDataSource,
  type SubtaskItem,
  type ThreadId,
  type ThreadSnapshot,
  type UnifiedFileDiff,
  stripMarkdown,
} from "@bosun/client-core";
import { usePanelOpeners } from "../state/panel-openers.ts";
import type { PanelKind, PanelTab } from "../state/right-panel.ts";
import type { Terminals } from "../state/terminals.ts";
import { ArtifactKindGlyph } from "./ArtifactPreviewPane.tsx";
import { canBrowseFiles, pathInProject } from "../files/paths.ts";
import { BrowserPanel, canShowServers } from "./BrowserPanel.tsx";
import { DiffView, type DiffLayout } from "./DiffView.tsx";
import { FilePanel } from "./FilePanel.tsx";
import { mattersOf } from "../state/matters.ts";
import { PlanPanel } from "./PlanPanel.tsx";
import { PrPanel } from "./pr-panel/PrPanel.tsx";
import { ActionButton } from "./kit.tsx";
import { SegmentedControl } from "./Primitives.tsx";
import { subtaskStateLabel } from "./OrchestrationMapView.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { TerminalUnavailable, TerminalView } from "./TerminalPanel.tsx";
import { useStoredState } from "./useStoredState.ts";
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
        for (const step of item.steps) if (step.status !== "failed" && step.status !== "declined" && step.status !== "interrupted") put(step.diff);
      } else if (item.kind === "approval" && item.state === "pending") {
        item.diffs?.forEach(put);
      }
    }
  }
  return { diffs: [...byPath.values()], extraChangedFiles: (snapshot.changedFiles ?? []).filter(path => path && !byPath.has(path)) };
}

const isLayout = (value: unknown): value is DiffLayout => value === "unified" || value === "split";
const LAYOUTS = [{ id: "unified", label: "统一" }, { id: "split", label: "并排" }] as const;

function DiffPanel({ source, snapshot, tab }: PanelViewProps<"diff">) {
  const { diffs, extraChangedFiles } = useMemo(() => changesOf(snapshot), [snapshot]);
  const totalChangedCount = diffs.length + extraChangedFiles.length;
  const canNote = !isThreadHandedOver(snapshot.summary) && !snapshot.summary.location.machineRemoved;
  const [layout, setLayout] = useStoredState<DiffLayout>("bosun.web.diff-layout.v1", "unified", isLayout);
  const { id: threadId, location } = snapshot.summary;
  const { openFile } = usePanelOpeners();
  /** What the button of a file does. It is missing for a file that cannot be read here. */
  const openerOf = (path: string, gone: boolean) => {
    const place = openFile && !gone && canBrowseFiles(source, snapshot.summary) ? pathInProject(path, location.path) : undefined;
    return place ? { onOpenFile: (line?: number) => openFile!(threadId, place, line) } : {};
  };
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tab.path || !body.current) return;
    const asked = pathInProject(tab.path, location.path) ?? tab.path;
    const file = [...body.current.querySelectorAll<HTMLElement>("[data-panel-file]")].find(({ dataset }) => dataset.panelFile === tab.path || dataset.panelFile === asked);
    if (file) body.current.scrollTop = file.offsetTop - body.current.offsetTop;
  }, [tab, location.path]);
  return (
    <div ref={body} className="bosun-split-pane__body">
      <div className="diff-panel__bar">
        <SegmentedControl items={LAYOUTS} value={layout} onChange={setLayout} label="差异的排列方式" role="radiogroup" size="sm" />
      </div>
      {totalChangedCount > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {diffs.map(d => (
            <div key={d.path} data-panel-file={d.path}>
              <DiffView diff={d} layout={layout} {...(canNote ? { notesFor: threadId } : {})} {...openerOf(d.movedTo ?? d.path, d.kind === "delete")} />
            </div>
          ))}
          {extraChangedFiles.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {extraChangedFiles.map(path => {
                const { onOpenFile } = openerOf(path, false);
                const row = { "data-panel-file": path, "data-testid": `split-changed-file:${path}`, className: "mono diff-panel__file", title: path };
                return onOpenFile
                  ? <button key={path} type="button" {...row} aria-label={`查看文件 ${path}`} onClick={() => onOpenFile()}>{path}</button>
                  : <div key={path} {...row}>{path}</div>;
              })}
            </div>
          )}
        </div>
      ) : (
        <div style={{ fontSize: 13, color: "var(--description)", padding: 12 }}>
          本线程还没有用编辑工具改过文件。
        </div>
      )}
      {source && <WorkspaceChangesSection key={snapshot.summary.id} source={source} thread={snapshot.summary} layout={layout} openerOf={openerOf} />}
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
                    {stripMarkdown(sub.summary)}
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

export function GitHubTab({ source, snapshot, tab }: PanelViewProps<"pr" | "issue">) {
  if (!source) return null;
  const { kind, repo, number } = tab;
  return <PrPanel key={`${kind}:${repo}#${number}`} source={source} snapshot={source.thread(tab.threadId) ?? snapshot} target={{ kind, repo, number }} ask={tab.kind === "pr" ? tab.view : undefined} request={tab} />;
}

/** The pull request that 打开面板 opens: the one of the thread's branch, or the first it opened. */
const firstPullRequest = ({ source, snapshot }: PanelContext) => (source?.githubPreviews ? github.threadPullRequests(snapshot)[0] : undefined);

function BrowserTab({ source, snapshot, tab }: PanelViewProps<"browser">) {
  const { openServer } = usePanelOpeners();
  return <BrowserPanel source={source} thread={snapshot.summary} tab={tab} onPick={port => openServer?.(snapshot.summary.id, port)} />;
}

const view = <K extends PanelKind>(entry: PanelView<K>) => entry as unknown as PanelView;

/** The views of 打开面板, in its order. A new view is one more entry. */
export const PANEL_VIEWS: readonly PanelView[] = [
  view({
    kind: "plan",
    label: "计划",
    icon: "list",
    shortcut: "l",
    available: () => true,
    count: ({ snapshot }) => mattersOf(snapshot.items).open.length,
    open: ({ snapshot }) => ({ kind: "plan", threadId: snapshot.summary.id }),
    View: PlanPanel,
  }),
  view({
    kind: "browser",
    label: "浏览器",
    icon: "globe",
    shortcut: "b",
    available: ({ source, snapshot }) => canShowServers(source, snapshot.summary),
    open: ({ snapshot }) => ({ kind: "browser", threadId: snapshot.summary.id }),
    View: BrowserTab,
  }),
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
    kind: "files",
    label: "文件",
    icon: "file",
    shortcut: "f",
    available: ({ source, snapshot }) => canBrowseFiles(source, snapshot.summary),
    open: ({ snapshot }) => ({ kind: "files", threadId: snapshot.summary.id }),
    View: FilePanel,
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
    kind: "pr",
    label: "PR",
    icon: "pull-request",
    shortcut: "p",
    available: context => firstPullRequest(context) !== undefined,
    open: context => ({ ...firstPullRequest(context)!, kind: "pr", threadId: context.snapshot.summary.id, view: "summary" }),
    View: GitHubTab,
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
