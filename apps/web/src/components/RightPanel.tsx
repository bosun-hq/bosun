import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArtifactItem, ThreadId } from "@bosun/client-core";
import { composes } from "./composing.ts";
import { shortcutHint } from "../state/shortcuts.ts";
import {
  activeTab,
  clampPanelWidth,
  closeTab,
  DEFAULT_PANEL_WIDTH,
  focusTab,
  hidePanel,
  MAX_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  openTab,
  showLauncher,
  showsLauncher,
  tabKey,
  toggleExpanded,
  type PanelLayout,
  type PanelTab,
} from "../state/right-panel.ts";
import { ArtifactKindGlyph, ArtifactPreviewPane } from "./ArtifactPreviewPane.tsx";
import { Icon } from "./Icon.tsx";
import { GitHubTab, PANEL_VIEWS, type PanelContext, type PanelView } from "./panel-views.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { useStoredState } from "./useStoredState.ts";
import "../styles/right-panel.css";

export { PanelOpenersProvider, usePanelOpeners, type PanelOpeners } from "../state/panel-openers.ts";

const viewOf = (kind: PanelTab["kind"]): PanelView | undefined => PANEL_VIEWS.find(entry => entry.kind === kind);

const isEditing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

function Launcher({ context, onOpen, onHide }: { context: PanelContext; onOpen: (tab: PanelTab) => void; onHide: () => void }) {
  const entries = PANEL_VIEWS.filter(entry => entry.available(context));
  const press = useRef<(event: KeyboardEvent) => void>(() => {});
  press.current = event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || composes(event) || isEditing(event.target)) return;
    if (document.querySelector('[aria-modal="true"], [role="menu"], [role="listbox"]')) return;
    const entry = entries.find(candidate => candidate.shortcut === event.key.toLowerCase());
    if (!entry) return;
    event.preventDefault();
    onOpen(entry.open(context));
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => press.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <div className="panel-launcher" data-testid="launcher">
      {entries.length === 0 ? (
        <div className="panel-launcher__empty" data-testid="launcher-empty">
          <strong>此线程暂无可用面板</strong>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onHide}>关闭右栏</button>
        </div>
      ) : (
        <div className="panel-launcher__list">
          <strong className="panel-launcher__title">打开面板</strong>
          {entries.map(entry => (
            <button
              key={entry.kind}
              type="button"
              className="panel-launcher__row"
              data-testid={`launcher:${entry.kind}`}
              aria-keyshortcuts={entry.shortcut}
              onClick={() => onOpen(entry.open(context))}
            >
              <Icon name={entry.icon} size={16} color="var(--subtitle)" />
              <span className="truncate panel-launcher__label">{entry.label}</span>
              <kbd className="mono panel-launcher__key" aria-hidden="true">{entry.shortcut.toUpperCase()}</kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function tabFace(tab: PanelTab, context: PanelContext): { title: string; icon: React.ReactNode; count?: number } {
  if (tab.kind === "child") return { title: tab.title, icon: <RuntimeLogo runtime={tab.runtime} size={14} /> };
  if (tab.kind === "artifact") return { title: tab.title, icon: <ArtifactKindGlyph kind={tab.artifactKind} size={14} /> };
  if (tab.kind === "pr") return { title: `PR #${tab.number}`, icon: <Icon name="pull-request" size={14} /> };
  if (tab.kind === "issue") return { title: `Issue #${tab.number}`, icon: <Icon name="hexagon-dot" size={14} /> };
  const entry = viewOf(tab.kind);
  const count = entry?.count?.(context) ?? 0;
  return { title: entry?.label ?? "", icon: entry && <Icon name={entry.icon} size={14} />, ...(count > 0 ? { count } : {}) };
}

function TabStrip({ layout, context, revealKey, onFocus, onClose }: {
  layout: PanelLayout;
  context: PanelContext;
  revealKey?: number;
  onFocus: (key: string) => void;
  onClose: (key: string) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const selected = showsLauncher(layout) ? null : layout.active;
  useLayoutEffect(() => {
    const reveal = () => {
      const row = strip.current;
      const tab = row?.querySelector<HTMLElement>('[data-active="true"]');
      if (!row || !tab) return;
      if (tab.offsetLeft < row.scrollLeft) row.scrollLeft = tab.offsetLeft;
      else if (tab.offsetLeft + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = tab.offsetLeft + tab.offsetWidth - row.clientWidth;
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [selected, revealKey, layout.tabs.length]);

  const move = (event: React.KeyboardEvent) => {
    const tabs = [...(strip.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const at = tabs.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const key = tabKey(layout.tabs[at]!);
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onClose(key);
      return;
    }
    const next = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next]!.focus({ preventScroll: true });
    onFocus(tabKey(layout.tabs[next]!));
  };

  return (
    <div ref={strip} className="panel-tabs" role="tablist" aria-label="右栏的标签" data-testid="split-pane-tabs" onKeyDown={move}>
      {layout.tabs.map((tab, index) => {
        const key = tabKey(tab);
        const active = key === selected;
        const { title, icon, count } = tabFace(tab, context);
        return (
          <div key={key} className="panel-tab" role="presentation" data-active={active}>
            <button
              type="button"
              role="tab"
              className="panel-tab__main"
              data-testid={`split-pane-tab:${key}`}
              aria-selected={active}
              tabIndex={active || (selected === null && index === 0) ? 0 : -1}
              title={title}
              onClick={() => onFocus(key)}
            >
              {icon}
              <span className="truncate">{title}</span>
              {count !== undefined && <span className="tabular panel-tab__count">{count}</span>}
            </button>
            <button type="button" className="panel-tab__close" tabIndex={-1} data-testid={`split-pane-tab-close:${key}`} aria-label={`关闭 ${title}`} onClick={() => onClose(key)}>
              <Icon name="x" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

const isWidth = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The edge between the thread and the panel. Dragging it or its arrow keys change the panel's width. */
function ResizeEdge({ panel, width, onWidth }: { panel: React.RefObject<HTMLElement | null>; width: number; onWidth: (width: number) => void }) {
  const drag = useRef<{ x: number; width: number; initial: number } | null>(null);
  const onWidthRef = useRef(onWidth);
  onWidthRef.current = onWidth;
  const [dragging, setDragging] = useState(false);
  const stop = () => {
    drag.current = null;
    setDragging(false);
  };
  useEffect(() => {
    if (!dragging) return;
    document.documentElement.dataset.bosunResizing = "col";
    const cancel = () => {
      const origin = drag.current;
      drag.current = null;
      setDragging(false);
      if (origin) onWidthRef.current(clampPanelWidth(origin.initial));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      delete document.documentElement.dataset.bosunResizing;
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [dragging]);
  return (
    <div
      className="panel-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整右栏宽度"
      aria-valuemin={MIN_PANEL_WIDTH}
      aria-valuemax={MAX_PANEL_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      data-testid="split-pane-edge"
      data-dragging={dragging || undefined}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        // The panel may be narrower than its saved width when the window is small.
        const currentWidth = panel.current?.offsetWidth || width;
        drag.current = { x: event.clientX, width: currentWidth, initial: width };
        setDragging(true);
      }}
      onPointerMove={event => { if (drag.current) onWidth(clampPanelWidth(drag.current.width + drag.current.x - event.clientX)); }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onDoubleClick={() => onWidth(DEFAULT_PANEL_WIDTH)}
      onKeyDown={event => {
        const step = { ArrowLeft: 16, ArrowRight: -16 }[event.key];
        if (step === undefined) return;
        event.preventDefault();
        onWidth(clampPanelWidth(width + step));
      }}
    />
  );
}

export type RightPanelProps = Omit<PanelContext, "openTabs"> & {
  layout: PanelLayout;
  onChange: (change: (layout: PanelLayout) => PanelLayout) => void;
  /** The window is too narrow for both, so the panel covers the thread. */
  drawer?: boolean;
  theme?: "light" | "dark";
  /** Changes when a tab was asked for again, to bring it into view. */
  revealKey?: number;
  resolveArtifact?: (tab: { threadId: ThreadId; artifactId: string }) => ArtifactItem | undefined;
  artifactLoadState?: (threadId: ThreadId, artifactId: string) => { loading: boolean; error: string | null };
  onRetryArtifactLoad?: (threadId: ThreadId, artifactId: string) => void;
  onOpenPublishSettings?: () => void;
  renderChildPane?: (child: { threadId: ThreadId }) => React.ReactNode;
  /** Opens a subtask's thread in the main column. */
  onPromote?: (threadId: ThreadId) => void;
};

/** The panel beside a thread (`apps/client/src/ui/SplitPane.tsx`): closable tabs, or 打开面板 while no tab shows. */
export function RightPanel({
  layout, onChange, drawer = false, theme = "light", revealKey, resolveArtifact, artifactLoadState, onRetryArtifactLoad, onOpenPublishSettings, renderChildPane, onPromote, ...rest
}: RightPanelProps) {
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = useStoredState("bosun.web.right-panel-width.v1", DEFAULT_PANEL_WIDTH, isWidth);
  const openTabs = useMemo(() => layout.tabs.map(tabKey), [layout.tabs]);
  const context: PanelContext = { ...rest, openTabs };
  const launcher = showsLauncher(layout);
  const tab = launcher ? undefined : activeTab(layout);
  const expanded = layout.expanded && !drawer;
  const hide = () => onChange(hidePanel);
  const close = (key: string) => onChange(current => closeTab(current, key));

  const content = () => {
    if (!tab) return <Launcher context={context} onOpen={next => onChange(current => openTab(current, next))} onHide={hide} />;
    if (tab.kind === "child") {
      return (
        <div className="bosun-split-pane__child-host" data-testid="subtask-right-pane" data-child-thread={tab.threadId}>
          <div className="bosun-split-breadcrumb" data-testid="subtask-right-breadcrumb">
            <div className="bosun-split-breadcrumb__trail">
              <span className="truncate bosun-split-breadcrumb__parent">{rest.snapshot.summary.title}</span>
              <span className="bosun-split-breadcrumb__sep" aria-hidden="true">›</span>
              <RuntimeLogo runtime={tab.runtime} size={13} />
              <span className="truncate bosun-split-breadcrumb__child">{tab.title}</span>
            </div>
          </div>
          <div className="bosun-split-pane__child-thread">{renderChildPane?.(tab)}</div>
        </div>
      );
    }
    if (tab.kind === "artifact") {
      const { threadId, artifactId } = tab;
      const item = resolveArtifact
        ? resolveArtifact(tab)
        : rest.snapshot.items.find((i): i is ArtifactItem => threadId === rest.snapshot.summary.id && i.kind === "artifact" && i.id === artifactId);
      const state = artifactLoadState?.(threadId, artifactId);
      const external = rest.onOpenArtifactExternal;
      return (
        <div className="bosun-split-pane__artifact-host" data-testid="artifact-right-pane" data-artifact-thread={threadId}>
          <ArtifactPreviewPane
            item={item}
            fallbackTitle={tab.title}
            theme={theme}
            loading={state?.loading ?? false}
            loadError={state?.error ?? null}
            source={rest.source}
            threadId={threadId}
            {...(onRetryArtifactLoad ? { onRetryLoad: () => onRetryArtifactLoad(threadId, artifactId) } : {})}
            onOpenPublishSettings={onOpenPublishSettings}
            onClose={() => close(tabKey(tab))}
            {...(external && item?.state === "active" ? { onOpenExternal: () => external(threadId, artifactId) } : {})}
          />
        </div>
      );
    }
    // An issue opens from a link only, so 打开面板 does not list it.
    const View = tab.kind === "issue" ? (GitHubTab as PanelView["View"]) : viewOf(tab.kind)?.View;
    if (!View) return null;
    // A subtask in this panel can ask for its own files and changes.
    const owner = "threadId" in tab && tab.threadId !== rest.snapshot.summary.id ? rest.source?.thread(tab.threadId) : undefined;
    return <View key={"threadId" in tab ? tab.threadId : rest.snapshot.summary.id} {...context} {...(owner ? { snapshot: owner } : {})} tab={tab} onClose={() => close(tabKey(tab))} />;
  };

  const pane = (
    <section
      ref={panel}
      className={`bosun-split-pane${drawer ? " bosun-split-pane--drawer" : ""}${expanded ? " bosun-split-pane--expanded" : ""}`}
      style={{ "--panel-width": `${clampPanelWidth(width)}px` } as React.CSSProperties}
      data-testid="desktop-split-pane"
      data-view={tab?.kind ?? "launcher"}
    >
      {!expanded && <ResizeEdge panel={panel} width={clampPanelWidth(width)} onWidth={setWidth} />}
      <div className="bosun-split-pane__head">
        <TabStrip layout={layout} context={context} {...(revealKey !== undefined ? { revealKey } : {})} onFocus={key => onChange(current => focusTab(current, key))} onClose={close} />
        <button type="button" className="bosun-chrome-icon-btn" data-testid="split-pane-add" aria-label="打开面板" title="打开面板" onClick={() => onChange(showLauncher)}>
          <Icon name="plus" size={15} />
        </button>
        <span className="bosun-split-pane__gap" />
        {tab?.kind === "child" && onPromote && (
          <button type="button" className="bosun-chrome-icon-btn" data-testid="split-pane-promote" aria-label="在主栏打开" title="在主栏打开" onClick={() => onPromote(tab.threadId)}>
            <Icon name="external" size={14} />
          </button>
        )}
        {!drawer && (tab?.kind !== "child" || expanded) && (
          <button type="button" className="bosun-chrome-icon-btn" data-testid="split-pane-expand" aria-label={expanded ? "还原右栏" : "展开右栏"} title={expanded ? "还原右栏" : "展开右栏"} onClick={() => onChange(toggleExpanded)}>
            <Icon name={expanded ? "minimize-2" : "maximize-2"} size={14} />
          </button>
        )}
        <button type="button" className="bosun-chrome-icon-btn" data-testid="split-pane-close-btn" aria-label="关闭右栏" title={`关闭右栏 ${shortcutHint("split")}`} onClick={hide}>
          <Icon name="x" size={14} />
        </button>
      </div>
      {content()}
    </section>
  );
  if (!drawer) return pane;
  return (
    <div className="panel-drawer">
      <button type="button" className="panel-drawer__scrim" data-testid="split-scrim" aria-label="关闭右栏抽屉" onClick={hide} />
      {pane}
    </div>
  );
}
