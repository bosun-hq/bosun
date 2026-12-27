import { useCallback, useEffect, useState, type SetStateAction } from "react";
import { addQuote, type DraftQuote, type DraftTarget, type PendingAttachment, type ThreadId } from "@bosun/client-core";

export interface WorkspacePane {
  id: string;
  threadId: ThreadId | null;
  focusItemId?: string | null;
}

export interface WorkspaceDesktop {
  id: string;
  name: string;
  panes: WorkspacePane[];
  focusedPaneId: string;
}

export interface WorkspaceLayoutState {
  desktops: WorkspaceDesktop[];
  activeDesktopId: string;
}

export interface PaneDraftState {
  text: string;
  attachments: PendingAttachment[];
  quotes: DraftQuote[];
  /** What a draft without a conversation is meant for. */
  target?: DraftTarget | undefined;
}

interface ScopedWorkspaceState {
  accountKey: string;
  layout: WorkspaceLayoutState;
  paneDrafts: Record<string, PaneDraftState>;
  dirty: boolean;
}

const MAX_PANES_PER_DESKTOP = 3;
const MAX_DESKTOPS = 6;
let idSeq = 0;

function nextId(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${idSeq.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

function storageKeyFor(accountKey: string): string {
  return `bosun.workspace.layout.v1:${accountKey}`;
}

export function createInitialWorkspaceLayout(initialThreadId: ThreadId | null = null): WorkspaceLayoutState {
  const paneId = "pane_1";
  const desktopId = "desk_1";
  return {
    desktops: [
      {
        id: desktopId,
        name: "桌面 1",
        panes: [{ id: paneId, threadId: initialThreadId }],
        focusedPaneId: paneId,
      },
    ],
    activeDesktopId: desktopId,
  };
}

function sanitizeLayout(raw: unknown): WorkspaceLayoutState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.desktops) || obj.desktops.length === 0) return null;
  const desktops: WorkspaceDesktop[] = [];
  for (const item of obj.desktops.slice(0, MAX_DESKTOPS)) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    if (typeof d.id !== "string" || !d.id.trim() || typeof d.name !== "string" || !d.name.trim()) continue;
    if (!Array.isArray(d.panes) || d.panes.length === 0) continue;
    const panes: WorkspacePane[] = [];
    for (const p of d.panes.slice(0, MAX_PANES_PER_DESKTOP)) {
      if (!p || typeof p !== "object") continue;
      const po = p as Record<string, unknown>;
      if (typeof po.id !== "string" || !po.id.trim()) continue;
      const threadId = typeof po.threadId === "string" && po.threadId.trim() ? po.threadId : null;
      panes.push({ id: po.id, threadId });
    }
    if (panes.length === 0) continue;
    const focusedPaneId =
      typeof d.focusedPaneId === "string" && panes.some(p => p.id === d.focusedPaneId)
        ? d.focusedPaneId
        : panes[0]!.id;
    desktops.push({ id: d.id, name: d.name.trim(), panes, focusedPaneId });
  }
  if (desktops.length === 0) return null;
  const activeDesktopId =
    typeof obj.activeDesktopId === "string" && desktops.some(d => d.id === obj.activeDesktopId)
      ? obj.activeDesktopId
      : desktops[0]!.id;
  return { desktops, activeDesktopId };
}

export function loadWorkspaceLayout(accountKey: string): WorkspaceLayoutState {
  if (typeof window === "undefined") return createInitialWorkspaceLayout();
  try {
    const raw = window.localStorage.getItem(storageKeyFor(accountKey));
    if (!raw) return createInitialWorkspaceLayout();
    const parsed = sanitizeLayout(JSON.parse(raw));
    return parsed ?? createInitialWorkspaceLayout();
  } catch {
    return createInitialWorkspaceLayout();
  }
}

export function saveWorkspaceLayout(accountKey: string, state: WorkspaceLayoutState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKeyFor(accountKey), JSON.stringify(state));
  } catch {
    // Best-effort local persistence.
  }
}

export function paneDraftKey(paneId: string, threadId: ThreadId): string {
  return `${paneId}::${threadId}`;
}

const NO_DRAFT: PaneDraftState = { text: "", attachments: [], quotes: [] };

/** Puts one draft in front of another. */
export function joinDrafts(first: PaneDraftState, second: PaneDraftState): PaneDraftState {
  return {
    text: [...new Set([first.text, second.text])].filter(t => t.trim()).join("\n\n"),
    attachments: [...first.attachments, ...second.attachments],
    quotes: second.quotes.reduce(addQuote, first.quotes),
    ...(second.target ?? first.target ? { target: second.target ?? first.target } : {}),
  };
}

/** Whether two drafts were written for the same place, model and permission. */
export const sameTarget = (a: DraftTarget | undefined, b: DraftTarget | undefined): boolean => {
  const key = (t: DraftTarget | undefined) => t && JSON.stringify([
    t.machineId, t.projectId, t.scratch, t.choice?.runtimeId, t.choice?.model, t.permissionMode, t.workspace, t.base, t.worktree]);
  return key(a) === key(b);
};

export const isEmptyDraft = ({ text, attachments, quotes }: PaneDraftState): boolean =>
  !text.trim() && attachments.length === 0 && quotes.length === 0;

/** Panes that close leave what was typed in them to another one. */
function handDraftsOver(
  drafts: Record<string, PaneDraftState>,
  closed: readonly string[],
  toPaneId: string,
): Record<string, PaneDraftState> {
  const next: Record<string, PaneDraftState> = {};
  for (const [key, draft] of Object.entries(drafts)) {
    const at = key.indexOf("::");
    const to = closed.includes(key.slice(0, at)) ? paneDraftKey(toPaneId, key.slice(at + 2)) : key;
    next[to] = next[to] ? joinDrafts(next[to], draft) : draft;
  }
  return next;
}

function createScopedState(accountKey: string): ScopedWorkspaceState {
  return {
    accountKey,
    layout: loadWorkspaceLayout(accountKey),
    paneDrafts: {},
    dirty: false,
  };
}

export function useWorkspaceLayout(accountKey: string) {
  const [state, setState] = useState<ScopedWorkspaceState>(() => createScopedState(accountKey));

  // Synchronously reconcile account transitions before rendering or persisting so the previous
  // account's layout and drafts can NEVER flash in UI or be written back under the new account key.
  const effectiveState = state.accountKey === accountKey ? state : createScopedState(accountKey);
  if (state.accountKey !== accountKey) {
    setState(effectiveState);
  }

  // Persist ONLY when the state belongs to the current accountKey AND was mutated by the user.
  useEffect(() => {
    if (state.accountKey !== accountKey || !state.dirty) return;
    saveWorkspaceLayout(state.accountKey, state.layout);
  }, [accountKey, state.accountKey, state.layout, state.dirty]);

  const { layout, paneDrafts } = effectiveState;

  const activeDesktop =
    layout.desktops.find(d => d.id === layout.activeDesktopId) ?? layout.desktops[0]!;
  const focusedPane =
    activeDesktop.panes.find(p => p.id === activeDesktop.focusedPaneId) ?? activeDesktop.panes[0]!;

  const updateScoped = useCallback(
    (fn: (cur: ScopedWorkspaceState) => ScopedWorkspaceState) => {
      setState(prev => {
        const base = prev.accountKey === accountKey ? prev : createScopedState(accountKey);
        return fn(base);
      });
    },
    [accountKey],
  );

  const updateActiveDesktop = useCallback(
    (fn: (desk: WorkspaceDesktop) => WorkspaceDesktop, closedPaneId?: string) => {
      updateScoped(cur => {
        const nextDesktops = cur.layout.desktops.map(d =>
          d.id === cur.layout.activeDesktopId ? fn(d) : d,
        );
        const desk = nextDesktops.find(d => d.id === cur.layout.activeDesktopId);
        const closed = closedPaneId && desk && !desk.panes.some(p => p.id === closedPaneId);
        const nextDrafts = closed ? handDraftsOver(cur.paneDrafts, [closedPaneId], desk.focusedPaneId) : cur.paneDrafts;
        return {
          ...cur,
          layout: { ...cur.layout, desktops: nextDesktops },
          paneDrafts: nextDrafts,
          dirty: true,
        };
      });
    },
    [updateScoped],
  );

  const setFocusedPane = useCallback(
    (paneId: string) => {
      updateActiveDesktop(desk =>
        desk.panes.some(p => p.id === paneId) ? { ...desk, focusedPaneId: paneId } : desk,
      );
    },
    [updateActiveDesktop],
  );

  const assignThreadToPane = useCallback(
    (paneId: string, threadId: ThreadId | null, focusItemId?: string | null) => {
      updateActiveDesktop(desk => ({
        ...desk,
        focusedPaneId: desk.panes.some(p => p.id === paneId) ? paneId : desk.focusedPaneId,
        panes: desk.panes.map(p =>
          p.id === paneId ? { ...p, threadId, focusItemId: focusItemId ?? null } : p,
        ),
      }));
    },
    [updateActiveDesktop],
  );

  const assignThreadToFocusedPane = useCallback(
    (threadId: ThreadId | null, focusItemId?: string | null) => {
      updateActiveDesktop(desk => ({
        ...desk,
        panes: desk.panes.map(p =>
          p.id === desk.focusedPaneId ? { ...p, threadId, focusItemId: focusItemId ?? null } : p,
        ),
      }));
    },
    [updateActiveDesktop],
  );

  const addPane = useCallback(
    (initialThreadId: ThreadId | null = null) => {
      updateActiveDesktop(desk => {
        if (desk.panes.length >= MAX_PANES_PER_DESKTOP) return desk;
        const paneId = nextId("pane");
        return {
          ...desk,
          panes: [...desk.panes, { id: paneId, threadId: initialThreadId }],
          focusedPaneId: paneId,
        };
      });
    },
    [updateActiveDesktop],
  );

  const removePane = useCallback(
    (paneId: string) => {
      updateActiveDesktop(desk => {
        if (desk.panes.length <= 1) return desk;
        const remaining = desk.panes.filter(p => p.id !== paneId);
        const nextFocused =
          desk.focusedPaneId === paneId ? remaining[remaining.length - 1]!.id : desk.focusedPaneId;
        return { ...desk, panes: remaining, focusedPaneId: nextFocused };
      }, paneId);
    },
    [updateActiveDesktop],
  );

  const addDesktop = useCallback(
    (initialThreadId: ThreadId | null = null) => {
      updateScoped(cur => {
        if (cur.layout.desktops.length >= MAX_DESKTOPS) return cur;
        const nextNum = cur.layout.desktops.length + 1;
        const desktopId = nextId("desk");
        const paneId = nextId("pane");
        return {
          ...cur,
          layout: {
            desktops: [
              ...cur.layout.desktops,
              {
                id: desktopId,
                name: `桌面 ${nextNum}`,
                panes: [{ id: paneId, threadId: initialThreadId }],
                focusedPaneId: paneId,
              },
            ],
            activeDesktopId: desktopId,
          },
          dirty: true,
        };
      });
    },
    [updateScoped],
  );

  const switchDesktop = useCallback(
    (desktopId: string) => {
      updateScoped(cur =>
        cur.layout.desktops.some(d => d.id === desktopId)
          ? { ...cur, layout: { ...cur.layout, activeDesktopId: desktopId }, dirty: true }
          : cur,
      );
    },
    [updateScoped],
  );

  const renameDesktop = useCallback(
    (desktopId: string, name: string) => {
      const clean = name.trim();
      if (!clean) return;
      updateScoped(cur => ({
        ...cur,
        layout: {
          ...cur.layout,
          desktops: cur.layout.desktops.map(d => (d.id === desktopId ? { ...d, name: clean } : d)),
        },
        dirty: true,
      }));
    },
    [updateScoped],
  );

  const closeDesktop = useCallback(
    (desktopId: string) => {
      updateScoped(cur => {
        if (cur.layout.desktops.length <= 1) return cur;
        const closing = cur.layout.desktops.find(d => d.id === desktopId);
        const remaining = cur.layout.desktops.filter(d => d.id !== desktopId);
        const activeDesktopId =
          cur.layout.activeDesktopId === desktopId
            ? remaining[remaining.length - 1]!.id
            : cur.layout.activeDesktopId;
        const nextDrafts = closing
          ? handDraftsOver(cur.paneDrafts, closing.panes.map(p => p.id), remaining.find(d => d.id === activeDesktopId)!.focusedPaneId)
          : cur.paneDrafts;
        return {
          ...cur,
          layout: { desktops: remaining, activeDesktopId },
          paneDrafts: nextDrafts,
          dirty: true,
        };
      });
    },
    [updateScoped],
  );

  const getPaneDraft = useCallback(
    (paneId: string, threadId: ThreadId): PaneDraftState =>
      paneDrafts[paneDraftKey(paneId, threadId)] ?? NO_DRAFT,
    [paneDrafts],
  );

  const updatePaneDraft = useCallback(
    (paneId: string, threadId: ThreadId, change: (cur: PaneDraftState) => PaneDraftState) => {
      const key = paneDraftKey(paneId, threadId);
      updateScoped(cur => {
        const next = change(cur.paneDrafts[key] ?? NO_DRAFT);
        if (next.text || next.attachments.length > 0 || next.quotes.length > 0) {
          return { ...cur, paneDrafts: { ...cur.paneDrafts, [key]: next } };
        }
        if (!(key in cur.paneDrafts)) return cur;
        const { [key]: _, ...rest } = cur.paneDrafts;
        return { ...cur, paneDrafts: rest };
      });
    },
    [updateScoped],
  );

  const setPaneDraftText = useCallback(
    (paneId: string, threadId: ThreadId, text: string) => updatePaneDraft(paneId, threadId, cur => ({ ...cur, text })),
    [updatePaneDraft],
  );

  const setPaneDraftAttachments = useCallback(
    (paneId: string, threadId: ThreadId, next: SetStateAction<PendingAttachment[]>) =>
      updatePaneDraft(paneId, threadId, cur => ({ ...cur, attachments: typeof next === "function" ? next(cur.attachments) : next })),
    [updatePaneDraft],
  );

  const setPaneDraftQuotes = useCallback(
    (paneId: string, threadId: ThreadId, next: SetStateAction<DraftQuote[]>) =>
      updatePaneDraft(paneId, threadId, cur => ({ ...cur, quotes: typeof next === "function" ? next(cur.quotes) : next })),
    [updatePaneDraft],
  );

  /** Carries what was typed for a thread, in every pane, over to the thread that goes on for it. */
  const moveDrafts = useCallback(
    (moves: ReadonlyMap<ThreadId, ThreadId>) => {
      updateScoped(cur => {
        const next = { ...cur.paneDrafts };
        let changed = false;
        for (const [key, draft] of Object.entries(cur.paneDrafts)) {
          const at = key.indexOf("::");
          const to = moves.get(key.slice(at + 2));
          if (!to) continue;
          const toKey = paneDraftKey(key.slice(0, at), to);
          const present = next[toKey] ?? NO_DRAFT;
          delete next[key];
          next[toKey] = joinDrafts(present, draft);
          changed = true;
        }
        return changed ? { ...cur, paneDrafts: next } : cur;
      });
    },
    [updateScoped],
  );

  const clearDrafts = useCallback(() => {
    updateScoped(cur => (Object.keys(cur.paneDrafts).length === 0 ? cur : { ...cur, paneDrafts: {} }));
  }, [updateScoped]);

  return {
    layout,
    activeDesktop,
    focusedPane,
    paneDrafts,
    getPaneDraft,
    canAddPane: activeDesktop.panes.length < MAX_PANES_PER_DESKTOP,
    canAddDesktop: layout.desktops.length < MAX_DESKTOPS,
    setFocusedPane,
    assignThreadToPane,
    assignThreadToFocusedPane,
    addPane,
    removePane,
    addDesktop,
    switchDesktop,
    renameDesktop,
    closeDesktop,
    setPaneDraftText,
    setPaneDraftAttachments,
    setPaneDraftQuotes,
    updatePaneDraft,
    moveDrafts,
    clearDrafts,
  };
}
