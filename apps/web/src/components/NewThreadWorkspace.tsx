import React, { useId, useRef, useState } from "react";
import {
  ATTACH_EMPTY, ATTACH_FOOTER, ATTACH_LABEL, ATTACH_RECHECK, ATTACH_TRUNCATED, attachLine, attachRows, BASE_SEARCH_OVER, baseLabel, baseMenu,
  checkoutSharers, defaultWorkspace, DIRTY_WORKTREE_REASON, formatRelativeTime, isRunning, projectKey, readRememberedBases, readRememberedWorkspaces,
  rememberBase, rememberWorkspace, runningSharers, runningWarning, searchBase, sharedLabel, SHARING_LIMITS, sharingIndex, withoutWorktrees, workspaceOffered, workspaceOptions,
  type BaseMenu, type DraftTarget, type BosunDataSource, type CreateThreadInput, type Machine, type ProjectInfo, type WorkspaceChoice, type WorkspaceMode,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { Button, Waiting } from "./kit.tsx";
import { BottomSheet, SegmentedControl } from "./Primitives.tsx";
import { useDismiss } from "./useDismiss.ts";
import { useProjectListing } from "./useProjectListing.ts";
import "../styles/new-thread.css";

const WORKSPACES_KEY = "bosun.web.new-thread-workspaces.v1";
const BASES_KEY = "bosun.web.new-thread-bases.v1";

function stored<T>(key: string, read: (value: unknown) => T): T {
  try {
    return read(JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return read(null);
  }
}
function store(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Only the memory is lost.
  }
}

/** What the last thread of a project started with. */
export const rememberedWorkspace = (key: string) => stored(WORKSPACES_KEY, readRememberedWorkspaces)[key];
export const keepWorkspace = (key: string, choice: WorkspaceMode) =>
  store(WORKSPACES_KEY, rememberWorkspace(stored(WORKSPACES_KEY, readRememberedWorkspaces), key, choice));

/** The directory a new thread will work in. Each project keeps its own choice while the page is open. */
export type DraftWorkspace = Pick<DraftTarget, "workspace" | "base" | "worktree">;

export function useNewThreadWorkspace({ source, machine, project, only, startsScratch, restored }: {
  source: BosunDataSource;
  machine: Machine | null;
  project: ProjectInfo | undefined;
  /** There is nothing to choose. */
  only?: WorkspaceMode | undefined;
  /** Without a choice, the thread starts outside of a project. */
  startsScratch: boolean;
  /** What the draft on this page was written for. The first one counts until the person picks something else. */
  restored?: DraftWorkspace | undefined;
}) {
  const [scratch, setScratch] = useState<boolean | null>(null);
  const [picked, setPicked] = useState<Record<string, WorkspaceChoice>>({});
  const [worktrees, setWorktrees] = useState<Record<string, string>>({});
  const [bases, setBases] = useState<Record<string, string | null>>({});
  const key = machine && project ? projectKey(machine.id, project.id) : null;

  const lists = Boolean(machine?.supportsWorkspaceList && machine.online && !only);
  const listing = useProjectListing(source, lists && machine && project ? { machineId: machine.id, projectId: project.id } : null);

  const { noGit } = listing;
  const offers = machine && noGit ? withoutWorktrees(machine) : machine;

  // The project says what was there when it was added; the listing is read when the page opens.
  const dirty = listing.listing?.checkout.dirty ?? project?.dirty;
  const fallback = defaultWorkspace(project && dirty !== undefined ? { ...project, dirty } : project, offers, key ? rememberedWorkspace(key) : undefined);
  // Picks of this page come first. One that was restored is never replaced by another.
  const asked = restored?.workspace;
  const kept = scratch === null && (!key || !(key in picked)) ? asked : undefined;
  const chosen = key ? picked[key] ?? (asked === "scratch" ? undefined : asked) : undefined;
  const valid = chosen && workspaceOffered(chosen, offers) ? chosen : undefined;
  /** The draft was written for another kind of folder than the machine offers now. */
  const lost = kept !== undefined && (only ? only !== kept : kept === "scratch" ? machine?.supportsScratch === false : !valid);
  const current: WorkspaceChoice = only ?? (lost ? kept : undefined)
    ?? ((scratch ?? (asked ? asked === "scratch" : startsScratch)) ? "scratch" : valid ?? fallback.choice);

  const threads = source.threads();
  const lookup = {
    title: (id: string) => threads.find(thread => thread.id === id)?.title,
    running: (id: string) => threads.some(thread => thread.id === id && isRunning(thread.badge)),
  };
  const rows = listing.listing ? attachRows(listing.listing, lookup, at => formatRelativeTime(at)) : [];
  const wantedWorktree = key ? worktrees[key] ?? restored?.worktree : undefined;
  const worktree = listing.listing?.worktrees.find(row => row.worktree === wantedWorktree && !row.blocked);
  const pickedBase = key && key in bases ? bases[key] : restored?.base;
  const base = key && listing.listing
    ? baseMenu(listing.listing, pickedBase !== undefined ? pickedBase : stored(BASES_KEY, readRememberedBases)[key])
    : undefined;
  /** The branch or commit of the draft is gone. */
  const baseLost = kept === "worktree" && typeof restored?.base === "string" && pickedBase === restored.base && base !== undefined && base.selected !== restored.base;
  const sharers = machine && project ? checkoutSharers(machine.id, project.id, sharingIndex(threads)) : [];

  return {
    current,
    lost: lost || baseLost,
    /** What a draft has to keep to be sent to the same folder later. */
    target: {
      workspace: current,
      ...(current === "attach" && wantedWorktree ? { worktree: wantedWorktree } : {}),
      ...(current === "worktree" && pickedBase !== undefined ? { base: pickedBase } : {}),
    } satisfies DraftWorkspace,
    /** The person picked a place on this page. */
    picked: scratch !== null,
    options: workspaceOptions(offers, noGit),
    /** The project's folder has changes, and that is why a new working tree is chosen. */
    dirtyDefault: !only && current === "worktree" && !valid && fallback.dirty,
    sharers: sharers.length,
    running: runningSharers(sharers).length,
    listing,
    rows,
    worktree,
    line: worktree ? attachLine(worktree, id => lookup.title(id) !== undefined) : null,
    worktreeRunning: rows.some(row => row.id === worktree?.worktree && row.running),
    base,
    complete: !lost && !baseLost && (current !== "attach" || worktree !== undefined),
    set(next: WorkspaceChoice) {
      setScratch(next === "scratch");
      if (next !== "scratch" && key) setPicked(prev => ({ ...prev, [key]: next }));
    },
    /** Leaves the choice to the project that was just picked. */
    toProject: () => setScratch(false),
    pickWorktree(id: string) { if (key) setWorktrees(prev => ({ ...prev, [key]: id })); },
    pickBase(value: string | null) { if (key) setBases(prev => ({ ...prev, [key]: value })); },
    fields(): Pick<CreateThreadInput, "workspaceMode" | "base" | "worktree"> {
      if (current === "attach") return { workspaceMode: "worktree", worktree: worktree!.worktree };
      return { workspaceMode: current, ...(current === "worktree" && base?.selected ? { base: base.selected } : {}) };
    },
    /** Keeps what a thread was created with. A toggle alone is never kept. */
    remember() {
      if (!key || only) return;
      if (current !== "attach") store(WORKSPACES_KEY, rememberWorkspace(stored(WORKSPACES_KEY, readRememberedWorkspaces), key, current));
      if (current === "worktree" && base) store(BASES_KEY, rememberBase(stored(BASES_KEY, readRememberedBases), key, base.selected));
    },
  };
}
type Workspace = ReturnType<typeof useNewThreadWorkspace>;

/** The working trees that a thread can join, with what the machine says about each. */
function AttachPicker({ ws, onPicked }: { ws: Workspace; onPicked?: () => void }) {
  const { listing, failed, recheck } = ws.listing;
  return (
    <div className="nt-attach" data-testid="attach-picker">
      {!listing ? (
        <div className="nt-attach__state">
          <span role="status" data-testid="attach-state">{failed ? "无法读取工作树，稍后再试" : <Waiting>正在读取工作树…</Waiting>}</span>
          {failed && <Button testId="attach-retry" label="重试" compact variant="tertiary" onClick={recheck} />}
        </div>
      ) : (
        <>
          {ws.rows.length === 0 && <p data-testid="attach-empty">{ATTACH_EMPTY}</p>}
          <div role="radiogroup" aria-label={ATTACH_LABEL}>
            {ws.rows.map(row => {
              const selected = ws.worktree?.worktree === row.id;
              return (
                <div key={row.id} className="nt-attach__row" data-selected={selected}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={Boolean(row.blocked)}
                    data-testid={`attach-row:${row.id}`}
                    onClick={() => {
                      ws.pickWorktree(row.id);
                      onPicked?.();
                    }}
                  >
                    <Icon name={selected ? "check" : "branch"} size={13} color="var(--subtitle)" />
                    <span>
                      <span className="nt-attach__title">
                        <strong className="truncate">{row.title}</strong>
                        {row.badges.map(badge => <span key={badge} className="badge">{badge}</span>)}
                      </span>
                      <small>{row.detail}</small>
                      {row.blocked && <small className="nt-warning" data-testid={`attach-blocked:${row.id}`}>{row.blocked}</small>}
                    </span>
                  </button>
                  {row.recheck && <Button testId={`attach-recheck:${row.id}`} label={ATTACH_RECHECK} compact variant="tertiary" onClick={recheck} />}
                </div>
              );
            })}
          </div>
          {listing.truncated.worktrees && <p className="nt-helper">{ATTACH_TRUNCATED}</p>}
        </>
      )}
      {ws.line && <p className="nt-attach__line" data-testid="attach-line" title={SHARING_LIMITS}>{ws.line}</p>}
      {ws.worktreeRunning && <p className="nt-warning" data-testid="attach-running">有已同步的线程正在这个工作树运行，可能互相改动文件</p>}
      <p className="nt-helper">{ATTACH_FOOTER}</p>
    </div>
  );
}

/** The branches and commits that a new working tree can start from. The first one is the default. */
function BaseChoices({ menu, onPick }: { menu: BaseMenu; onPick: (value: string | null) => void }) {
  const [query, setQuery] = useState("");
  const many = menu.sections.reduce((count, section) => count + section.entries.length, 0) > BASE_SEARCH_OVER;
  const row = (value: string | null, label: string, detail?: string) => (
    <button key={value ?? "default"} type="button" role="radio" aria-checked={menu.selected === value} data-testid={`base-entry:${value ?? "default"}`} className="nt-base__row" onClick={() => onPick(value)}>
      <span>{label}</span>
      <small className="truncate">{detail}</small>
      {menu.selected === value && <Icon name="check" size={13} color="var(--title)" />}
    </button>
  );
  return (
    <div className="nt-base" role="radiogroup" aria-label="基于" data-testid="base-menu">
      {many && (
        <input className="nt-base__search" data-testid="base-search" aria-label="搜索分支或提交" placeholder="搜索分支或提交" autoComplete="off" autoCorrect="off" spellCheck={false}
          value={query} onChange={event => setQuery(event.target.value)} />
      )}
      {row(null, menu.defaultLabel)}
      {menu.unlisted && row(menu.unlisted.value, menu.unlisted.label)}
      {searchBase(menu.sections, query).map(section => (
        <div key={section.id}>
          <h4>{[section.title, section.subtitle].filter(Boolean).join(" · ")}</h4>
          {section.entries.map(entry => row(entry.value, entry.label, entry.detail))}
        </div>
      ))}
    </div>
  );
}

function BaseControl({ ws, menu }: { ws: Workspace; menu: BaseMenu }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const popover = useId();
  useDismiss(root, open, () => setOpen(false));
  return (
    <>
      <div ref={root} className="nt-base-anchor">
        <button type="button" className="nt-base-trigger" data-testid="base-trigger" aria-expanded={open} aria-controls={open ? popover : undefined} onClick={() => setOpen(!open)}>
          <span className="truncate">{baseLabel(menu)}</span>
          <Icon name="chevron-down" size={11} color="var(--description)" />
        </button>
        {open && (
          <div id={popover} className="nt-base-popover">
            <BaseChoices menu={menu} onPick={value => {
              ws.pickBase(value);
              setOpen(false);
            }} />
          </div>
        )}
      </div>
      {menu.note && <p className="nt-base-note" data-testid="base-note">{menu.note}</p>}
    </>
  );
}

const running = (ws: Workspace) => (ws.current === "main" ? runningWarning(ws.running) : null);
const RunningDot = () => <i className="nt-running" data-testid="new-thread-workspace-running" role="img" aria-label="有线程正在主目录运行" />;

/** The choice under the composer of the desktop page. */
export function WorkspaceSegments({ ws }: { ws: Workspace }) {
  const warning = running(ws);
  return (
    <div className="nt-workspace">
      <div className="nt-workspace__row">
        <SegmentedControl<WorkspaceChoice>
          role="radiogroup"
          size="xs"
          label="工作区"
          scrollable
          testId="workspace-mode-segments"
          value={ws.current}
          onChange={ws.set}
          items={ws.options.map(option => ({
            id: option.id,
            label: option.id === "main" ? sharedLabel(ws.sharers) : option.label,
            testId: `new-thread-workspace:${option.id}`,
            ...(option.disabled ? { disabled: true, title: option.disabled } : option.id === "main" && ws.sharers > 0 ? { title: SHARING_LIMITS } : {}),
            ...(option.id === "worktree" ? { leading: <Icon name="branch" size={12} /> } : {}),
            ...(option.id === "main" && ws.running > 0 ? { trailing: <RunningDot /> } : {}),
          }))}
        />
        {ws.dirtyDefault && <span className="nt-warning" data-testid="new-thread-worktree-reason">{DIRTY_WORKTREE_REASON}</span>}
      </div>
      {warning && <p className="nt-warning" data-testid="new-thread-shared-warning" title={SHARING_LIMITS}>{warning}</p>}
      {ws.current === "worktree" && ws.base && <BaseControl ws={ws} menu={ws.base} />}
      {ws.current === "attach" && <AttachPicker ws={ws} />}
    </div>
  );
}

/** The same choice on a phone: a pill that opens a sheet. */
export function WorkspacePill({ ws }: { ws: Workspace }) {
  const [sheet, setSheet] = useState<"workspace" | "attach" | "base" | null>(null);
  const close = () => setSheet(null);
  const warning = running(ws);
  const label = ws.options.find(option => option.id === ws.current)?.label ?? "主目录";
  return (
    <div className="nt-pill-block">
      <div className="nt-workspace__row">
        <button type="button" className="nt-touch" data-testid="new-thread-workspace" aria-label={`工作区：${label}`} aria-haspopup="dialog" onClick={() => setSheet("workspace")}>
          <span className="nt-pill">
            <Icon name="branch" size={12} />
            {label}
            {ws.current === "main" && ws.running > 0 && <RunningDot />}
            <Icon name="chevron-down" size={12} />
          </span>
        </button>
        {ws.dirtyDefault && <span className="nt-warning" data-testid="new-thread-worktree-reason">{DIRTY_WORKTREE_REASON}</span>}
      </div>
      {warning && <p className="nt-warning" data-testid="new-thread-shared-warning">{warning}</p>}
      {ws.current === "attach" && (
        <button type="button" className="nt-target" data-testid="new-thread-target" onClick={() => setSheet("attach")}>
          <span className="truncate">{ws.line ?? "选择工作树"}</span>
          <Icon name="chevron-right" size={12} color="var(--helper)" />
        </button>
      )}
      {ws.current === "worktree" && ws.base && (
        <>
          <button type="button" className="nt-target" data-testid="new-thread-base" onClick={() => setSheet("base")}>
            <span className="truncate">{baseLabel(ws.base)}</span>
            <Icon name="chevron-right" size={12} color="var(--helper)" />
          </button>
          {ws.base.note && <p className="nt-base-note" data-testid="base-note">{ws.base.note}</p>}
        </>
      )}

      <BottomSheet open={sheet === "workspace"} title="工作区" testId="workspace-choice-sheet" onClose={close}>
        <div className="bosun-mode-sheet-card" role="radiogroup" aria-label="工作区">
          {ws.options.map((option, i) => {
            const note = option.disabled ?? (option.id === "main" ? runningWarning(ws.running) : null);
            const active = option.id === ws.current;
            return (
              <button key={option.id} type="button" role="radio" aria-checked={active} disabled={Boolean(option.disabled)} data-testid={`new-thread-workspace:${option.id}`}
                className={`nt-choice${i > 0 ? " bosun-mode-sheet-row--sep" : ""}`}
                onClick={() => {
                  ws.set(option.id);
                  setSheet(option.id === "attach" ? "attach" : null);
                }}>
                <span>
                  <strong>{option.id === "main" ? sharedLabel(ws.sharers) : option.label}</strong>
                  <small>{option.description}</small>
                  {note && <small className="nt-warning">{note}</small>}
                </span>
                {active && <Icon name="check" size={18} color="var(--title)" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>
      <BottomSheet open={sheet === "attach"} title={ATTACH_LABEL} testId="attach-sheet" onClose={close}>
        <AttachPicker ws={ws} onPicked={close} />
      </BottomSheet>
      <BottomSheet open={sheet === "base" && ws.base !== undefined} title="基于" testId="base-sheet" onClose={close}>
        {ws.base && <BaseChoices menu={ws.base} onPick={value => {
          ws.pickBase(value);
          close();
        }} />}
      </BottomSheet>
    </div>
  );
}
