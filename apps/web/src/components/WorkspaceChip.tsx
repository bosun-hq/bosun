import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ACTION_LABEL, chipBadges, cleanAtText, indexedSharers, MISSING_COMPOSER_TEXT, sharersLine, SHARING_LIMITS, sharingIndex, SHOW_ATTACHED_LABEL,
  workspaceChip, type BosunDataSource, type ThreadId, type ThreadSummary,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { Button } from "./kit.tsx";
import { useDismiss } from "./useDismiss.ts";
import { usePopoverPlacement } from "./usePopoverPlacement.ts";
import { useWorkspaceActions, WorkspaceConfirm, WorkspaceMessage } from "./WorkspaceActions.tsx";
import "../styles/composer.css";

/** The directory that a thread works in, who else works there, and what can be done with it. */
export function useWorkspace(source: BosunDataSource, thread: ThreadSummary, unreachable = false) {
  const threads = source.threads();
  const index = useMemo(() => sharingIndex(threads), [threads]);
  const { attachment, location } = thread;
  const owner = attachment?.owner ? threads.find(t => t.id === attachment.owner && t.location.machineId === location.machineId) : undefined;
  const sharers = indexedSharers(thread, index);
  // The one who made a working tree pins it, for everyone who works in it.
  const actions = useWorkspaceActions(source, location.machineId, (attachment ? owner : thread)?.workspace);
  return { chip: workspaceChip(thread, sharers, Date.now(), { owner, unreachable }), sharers, actions, threads };
}
type Workspace = ReturnType<typeof useWorkspace>;

/** A folder can have dozens of threads. More of them would push the figures below out of sight. */
const LISTED_SHARERS = 3;

function WorkspaceDetails({ workspace, onOpenThread, rows = false }: {
  workspace: Workspace; onOpenThread: ((id: ThreadId) => void) | undefined;
  /** The panel has a column for the labels. */
  rows?: boolean;
}) {
  const { chip, sharers, actions, threads } = workspace;
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!chip) return null;
  const shared = sharersLine(chip.sharers);
  const base = chip.baseCommit && `基于 ${chip.baseCommit}`;
  const line = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");
  const rest = [cleanAtText(chip, now), chip.size && `占用 ${chip.size}`, chip.pinned && "已固定"];
  const facts = line(chip.kindLabel, base, ...rest);
  const listed = all ? sharers : sharers.slice(0, LISTED_SHARERS);
  return (
    <div className="ws-details" data-testid="workspace-details">
      {rows && <>
        {chip.branch && <div className="bosun-details__fact"><span>分支</span><div><code className="truncate" title={chip.branch}>{chip.branch}</code></div></div>}
        <div className="bosun-details__fact"><span>工作区</span><div>
          <span className="truncate" title={facts} data-testid="workspace-facts">{line(chip.kindLabel, ...rest)}</span>
          {chip.stateLabel && <span className="bosun-details__state" data-tone={chip.stateTone} data-testid="workspace-state">{chip.stateLabel}</span>}
        </div></div>
      </>}
      {!rows && <><div className="ws-details__head">
        <Icon name="branch" size={14} color="var(--description)" />
        <strong className="truncate">{chip.branch || chip.kindLabel}</strong>
        {chip.stateLabel && <span className={`badge badge--${chip.stateTone ?? "neutral"}`} data-testid="workspace-state">{chip.stateLabel}</span>}
      </div>
      <p data-testid="workspace-facts">{facts}</p></>}
      {chip.ownerTitle && <p data-testid="workspace-owner">来自「{chip.ownerTitle}」</p>}
      {chip.note && <p className="ws-details__note" data-testid="workspace-note">{chip.note}</p>}
      {chip.attachedThreads && (
        <div className="ws-details__threads">
          <p data-testid="workspace-attached">{SHOW_ATTACHED_LABEL}</p>
          {chip.attachedThreads.map(id => {
            const title = threads.find(t => t.id === id)?.title;
            return (
              <button key={id} type="button" disabled={!title || !onOpenThread} data-testid={`workspace-attached:${id}`} onClick={() => onOpenThread?.(id)}>
                <span className="truncate">{title ?? "未同步的线程"}</span>
              </button>
            );
          })}
        </div>
      )}
      {chip.blockers.map(blocker => (
        <p key={blocker.code} className="ws-details__blocker" data-testid={`workspace-blocker:${blocker.code}`}>
          <Icon name="alert" size={12} color="var(--warning-fg)" />
          <span>{blocker.title}：{blocker.step}</span>
        </p>
      ))}
      {shared && (
        <div className="ws-details__threads">
          <p data-testid="workspace-sharers" title={SHARING_LIMITS}>{shared}</p>
          {listed.map(thread => (
            <button key={thread.id} type="button" disabled={!onOpenThread} data-testid={`workspace-sharer:${thread.id}`} aria-label={`打开 ${thread.title}`} onClick={() => onOpenThread?.(thread.id)}>
              {(thread.badge === "running" || thread.badge === "waiting_approval") && <i aria-label="运行中" />}
              <span className="truncate">{thread.title}</span>
              <small>{thread.location.machineName}</small>
            </button>
          ))}
          {sharers.length > LISTED_SHARERS && (
            <button type="button" aria-expanded={all} data-testid="workspace-sharers-more" onClick={() => setAll(!all)}>
              {all ? "收起" : `再显示 ${sharers.length - LISTED_SHARERS} 个`}
            </button>
          )}
        </div>
      )}
      {actions.available && chip.actions.length > 0 && (
        <div className="ws-details__actions">
          {chip.actions.map(action => (
            <Button key={action} testId={`workspace-action:${action}`} label={ACTION_LABEL[action]} compact variant={action === "discard" ? "tertiary" : "secondary"}
              busy={actions.busy === action} disabled={actions.busy !== undefined || actions.checking} onClick={() => actions.press(action)} />
          ))}
        </div>
      )}
      <WorkspaceMessage actions={actions} testId="workspace-message" />
    </div>
  );
}

/** Opens the details above the composer. */
export function WorkspaceChip({ source, thread, unreachable, onRetry, onOpenThread }: {
  source: BosunDataSource;
  thread: ThreadSummary;
  /** The machine could not get at the working tree the last time. */
  unreachable: boolean;
  onRetry: () => Promise<void>;
  onOpenThread?: ((id: ThreadId) => void) | undefined;
}) {
  const workspace = useWorkspace(source, thread, unreachable);
  const { chip, actions } = workspace;
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const popover = useId();
  const { below, maxHeight } = usePopoverPlacement(root, open, 240);
  const asking = actions.confirming !== undefined;
  useDismiss(root, open && !asking, () => setOpen(false));
  if (!chip) return null;
  const badges = chipBadges(chip);
  return (
    <>
      <span className="ws-chip" ref={root}>
        <button type="button" className="ws-chip__button" data-testid="workspace-chip" aria-expanded={open} aria-controls={popover} title={chip.sharers > 0 ? SHARING_LIMITS : undefined}
          aria-label={[`工作区：${chip.text}`, ...badges, sharersLine(chip.sharers)].filter(Boolean).join("，")} onClick={() => setOpen(!open)}>
          <Icon name="branch" size={13} color="var(--description)" />
          <span className="truncate">{chip.text}</span>
          {badges.map(badge => <small key={badge} data-warning={(badge === chip.stateLabel && chip.stateTone === "warning") || undefined}>{badge}</small>)}
        </button>
        {open && (
          <div id={popover} role="dialog" aria-label="工作区" className={`ws-popover${below ? " ws-popover--below" : ""}`} style={{ maxHeight }}>
            <WorkspaceDetails workspace={workspace} onOpenThread={onOpenThread && (id => { setOpen(false); onOpenThread(id); })} />
          </div>
        )}
      </span>
      {unreachable && (
        <Button testId="workspace-retry" label="重试" compact variant="tertiary" busy={checking} onClick={() => {
          setChecking(true);
          return onRetry().finally(() => setChecking(false));
        }} />
      )}
      <WorkspaceConfirm actions={actions} />
    </>
  );
}

/** The same details in the panel next to the thread. */
export function WorkspaceSection({ source, thread, onOpenThread }: { source: BosunDataSource; thread: ThreadSummary; onOpenThread: (id: ThreadId) => void }) {
  const workspace = useWorkspace(source, thread);
  if (!workspace.chip) return null;
  return (
    <div data-testid="details-workspace" className="ws-section">
      <WorkspaceDetails rows workspace={workspace} onOpenThread={onOpenThread} />
      <WorkspaceConfirm actions={workspace.actions} />
    </div>
  );
}

/** Stands where the composer would, once the working tree of a thread is gone. */
export function MissingWorktreeBar({ desktop, onNewThread }: { desktop: boolean; onNewThread: (() => void) | undefined }) {
  return (
    <div className={desktop ? "composer-wrap composer-wrap--desktop" : "composer-wrap"}>
      <div className="composer-inner composer-blocked" data-testid="missing-worktree">
        <p data-tone="danger">{MISSING_COMPOSER_TEXT}</p>
        {onNewThread && <Button testId="missing-new-thread" label="新建线程" compact onClick={onNewThread} />}
      </div>
    </div>
  );
}
