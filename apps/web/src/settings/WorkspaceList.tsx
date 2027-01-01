import React, { useEffect, useMemo, useState } from "react";
import {
  ACTION_LABEL, BLOCKED_TEXT, chipBadges, diskSize, HELD_TEXT, heldRowText, machineWorkspaces, pooledListings, retainedRowText, sharingIndex, sourceLabel,
  workspaceActions, WORKSPACE_LIST_LIMITS, WORKSPACE_STATE_LABEL, worktreeBranch,
  type BosunDataSource, type Machine, type MachineTools, type MachineWorkspaceRow, type ThreadId, type WorkspaceChipAction,
} from "@bosun/client-core";
import { Icon } from "../components/Icon.tsx";
import { MoreMenu, Waiting } from "../components/kit.tsx";
import { useWorkspaceActions, WorkspaceConfirm, WorkspaceMessage, type WorkspaceActions } from "../components/WorkspaceActions.tsx";
import { reachable } from "./parts.tsx";

type Listing = Awaited<ReturnType<MachineTools["projectWorkspaces"]>>;
type Open = ((id: ThreadId) => void) | undefined;

/** 工作区列表: closed until asked for, because a machine that lists its working trees is asked project by project. */
export function WorkspaceList({ source, machine, onOpenThread }: { source: BosunDataSource; machine: Machine; onOpenThread: Open }) {
  const [open, setOpen] = useState(false);
  const lists = source.machineTools !== undefined && machine.supportsWorkspaceList === true;
  const [listings, setListings] = useState<Readonly<Record<string, Listing | "failed">>>({});
  const projects = machine.projects.map(project => project.id).join(" ");
  const online = reachable(machine);
  useEffect(() => {
    if (!open || !lists) return;
    let current = true;
    void pooledListings(projects.split(" ").filter(Boolean), async project => {
      const listing = online
        ? await source.machineTools!.projectWorkspaces(machine.id, project).catch(() => "failed" as const)
        : "failed" as const;
      if (current) setListings(prev => listing === "failed" && prev[project] ? prev : { ...prev, [project]: listing });
    });
    return () => { current = false; };
  }, [open, lists, projects, online, machine.id, source]);
  const threads = source.threads();
  const known = useMemo(() => machineWorkspaces(threads, machine.id, sharingIndex(threads)), [threads, machine.id]);
  const count = lists
    ? Object.values(listings).reduce((sum, listing) => sum + (listing === "failed" ? 0 : listing.worktrees.length + listing.retained.length), 0)
    : known.length;
  return (
    <div className="set-trees" data-testid={`workspace-list:${machine.id}`}>
      <button type="button" className="set-trees__toggle" aria-expanded={open} aria-label={`${machine.name} 的工作区列表`}
        data-testid={`workspace-list-toggle:${machine.id}`} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />{open || !lists ? `工作区列表 · ${count}` : "工作区列表"}
      </button>
      {open && (
        <div className="set-trees__body">
          {lists ? machine.projects.map(project => (
            <section key={project.id}>
              <h4>{project.name}</h4>
              <ProjectTrees source={source} machine={machine} listing={listings[project.id]} onOpenThread={onOpenThread} />
            </section>
          )) : <>
            {known.length === 0 && <p data-testid={`workspace-list-empty:${machine.id}`}>没有已知的工作区</p>}
            {known.map(row => <KnownTree key={row.thread} source={source} machine={machine} row={row} onOpenThread={onOpenThread} />)}
            <p>{WORKSPACE_LIST_LIMITS}</p>
          </>}
        </div>
      )}
    </div>
  );
}

function ProjectTrees({ source, machine, listing, onOpenThread }: { source: BosunDataSource; machine: Machine; listing: Listing | "failed" | undefined; onOpenThread: Open }) {
  if (!listing) return <p><Waiting>正在读取…</Waiting></p>;
  if (listing === "failed") return <p>无法读取这个项目的工作区</p>;
  return <>
    {listing.worktrees.length + listing.retained.length === 0 && <p>没有工作区</p>}
    {listing.worktrees.map(row => <ListedTree key={row.worktree} source={source} machine={machine} row={row} onOpenThread={onOpenThread} />)}
    {listing.retained.map(row => (
      <div key={row.worktree} className="set-tree" data-testid={`workspace-retained:${row.worktree}`}>
        <b>{row.branch ? row.branch.replace("refs/heads/", "") : "游离 HEAD"}</b>
        <span>{[retainedRowText(row), row.bytes !== undefined && diskSize(row.bytes)].filter(Boolean).join(" · ")}</span>
      </div>
    ))}
    {(listing.truncated.worktrees || listing.truncated.retained) && <p>还有更多工作树未显示</p>}
  </>;
}

const menuOf = (actions: WorkspaceActions, offered: readonly WorkspaceChipAction[], id: string) => offered.map(action => ({
  id: `workspace-row:${id}-${action}`, label: ACTION_LABEL[action], danger: action === "discard", dim: actions.busy !== undefined || actions.checking,
  onSelect: () => { if (!actions.busy && !actions.checking) actions.press(action); },
}));

function ListedTree({ source, machine, row, onOpenThread }: {
  source: BosunDataSource; machine: Machine; row: Listing["worktrees"][number]; onOpenThread: Open;
}) {
  const threads = source.threads();
  const owner = threads.find(thread => thread.id === row.owner && thread.location.machineId === machine.id);
  const actions = useWorkspaceActions(source, machine.id, owner?.workspace);
  const held = row.attachedCount > 0;
  const offered = workspaceActions(owner?.workspace).filter(action => !held || action === "pin" || action === "unpin");
  const state = owner?.workspace?.state ?? row.state;
  const facts = [sourceLabel(row, id => threads.find(thread => thread.id === id)?.title), state && WORKSPACE_STATE_LABEL[state],
    (owner?.workspace?.pinned ?? row.pinned) && "已固定", row.dirty === true && "有改动"].filter(Boolean).join(" · ");
  return (
    <div className="set-tree" data-testid={`workspace-row:${row.worktree}`}>
      <div className="set-tree__line">
        <div><b>{worktreeBranch(row.branch, row.head)}</b><span>{facts}</span></div>
        {owner && onOpenThread && (
          <button type="button" className="set-link" data-testid={`workspace-row-open:${row.worktree}`} aria-label={`打开 ${owner.title}`} onClick={() => onOpenThread(owner.id)}>打开线程</button>
        )}
        {actions.available && offered.length > 0 && (
          <MoreMenu testId={`workspace-row:${row.worktree}-menu`} label={`${worktreeBranch(row.branch, row.head)} 的操作`} items={menuOf(actions, offered, row.worktree)} />
        )}
      </div>
      {held && <><span data-warn>{heldRowText(row.attachedCount)}</span>{row.source === "managed" && <span>{HELD_TEXT}</span>}</>}
      {row.blocked && <span>{BLOCKED_TEXT[row.blocked]}</span>}
      <WorkspaceMessage actions={actions} testId={`workspace-row-message:${row.worktree}`} />
      <WorkspaceConfirm actions={actions} />
    </div>
  );
}

function KnownTree({ source, machine, row, onOpenThread }: { source: BosunDataSource; machine: Machine; row: MachineWorkspaceRow; onOpenThread: Open }) {
  const actions = useWorkspaceActions(source, machine.id, source.threads().find(thread => thread.id === row.thread)?.workspace);
  const { chip } = row;
  return (
    <div className="set-tree" data-testid={`workspace-row:${row.thread}`}>
      <div className="set-tree__line">
        <div>
          <b>{chip.branch}</b>
          <span>
            <button type="button" className="set-link" data-testid={`workspace-row-open:${row.thread}`} disabled={!onOpenThread} onClick={() => onOpenThread?.(row.thread)}>{row.title}</button>
            {[" ", chip.kindLabel, ...chipBadges(chip), row.archived && "已归档"].filter(Boolean).join(" · ").slice(2)}
          </span>
        </div>
        {actions.available && chip.actions.length > 0 && (
          <MoreMenu testId={`workspace-row:${row.thread}-menu`} label={`${chip.branch} 的操作`} items={menuOf(actions, chip.actions, row.thread)} />
        )}
      </div>
      <WorkspaceMessage actions={actions} testId={`workspace-row-message:${row.thread}`} />
      <WorkspaceConfirm actions={actions} />
    </div>
  );
}
