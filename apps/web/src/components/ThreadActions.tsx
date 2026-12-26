import React, { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import {
  canRetryDelete, threadActionFailure, threadDeleteFailure, threadDeleteLines, threadDeleteMessages, ticketEdit, TITLE_TOO_LONG, titleCounter, titleEdit,
  type BosunDataSource, type ThreadDeleteOutcome, type ThreadId, type ThreadSummary,
} from "@bosun/client-core";
import type { WorkStatus } from "@bosun/protocol";
import { Bullets, Button, ErrorLine, Field, Modal } from "./kit.tsx";
import { ForkDialog, type ForkRequest, type ForkStart } from "./Fork.tsx";
import { isThreadMovedOrMoving } from "./MoveThread.tsx";
import { threadTicket } from "./sidebar-model.ts";

export type ThreadEdit = "pin" | "archive" | "complete" | "status";

export interface ThreadActions {
  source: BosunDataSource;
  /** The change that is on its way for a thread. */
  pending(id: ThreadId): ThreadEdit | undefined;
  /** Why the last change to a thread was not kept. */
  failure(id: ThreadId): string | undefined;
  /** Whether the person can change what is shown of this thread. A thread that moved to another machine is fixed. */
  editable(thread: ThreadSummary): boolean;
  /** Each of these answers whether the change was kept. */
  setPinned(id: ThreadId, pinned: boolean): Promise<boolean>;
  setArchived(id: ThreadId, archived: boolean): Promise<boolean>;
  setStatus(id: ThreadId, status: WorkStatus | null): Promise<boolean>;
  /** Archives the thread and marks its task as done. */
  complete(id: ThreadId): Promise<boolean>;
  /** Opens the dialog that asks for the new name. */
  rename(thread: ThreadSummary): void;
  /** Opens the dialog that asks whether to delete the thread for good. */
  remove(thread: ThreadSummary): void;
  /** Opens the dialog that starts a new thread from a message of this one. */
  fork(request: ForkRequest): void;
  /** What the person has to attach again before the first message of a fork. */
  reattach(id: ThreadId): readonly string[] | undefined;
  openProjectSettings(): void;
}

const Context = createContext<ThreadActions | null>(null);

export const useThreadActions = () => useContext(Context);

/** What can be done with a thread from its menu. The dialogs live here because a sidebar row and its menu can go away under them. */
export function ThreadActionsProvider({ source, onDeleted, onForked, onOpenProjectSettings, children }: {
  source: BosunDataSource;
  onDeleted: (id: ThreadId) => void;
  /** Opens the new thread, with what the person can send first. */
  onForked: (id: ThreadId, draft: string) => void;
  onOpenProjectSettings: () => void;
  children: ReactNode;
}) {
  const [pending, setPending] = useState<ReadonlyMap<ThreadId, ThreadEdit>>(new Map());
  const [failures, setFailures] = useState<ReadonlyMap<ThreadId, string>>(new Map());
  const [renaming, setRenaming] = useState<ThreadSummary | null>(null);
  const [removing, setRemoving] = useState<ThreadSummary | null>(null);
  const [forking, setForking] = useState<ForkRequest | null>(null);
  const [reattach, setReattach] = useState<ReadonlyMap<ThreadId, readonly string[]>>(new Map());
  const busy = useRef(new Set<ThreadId>());
  const openSettings = useRef(onOpenProjectSettings);
  openSettings.current = onOpenProjectSettings;

  const actions = useMemo<ThreadActions>(() => {
    const change = async (id: ThreadId, kind: ThreadEdit, write: () => Promise<unknown>): Promise<boolean> => {
      if (busy.current.has(id)) return false;
      busy.current.add(id);
      setPending(known => new Map(known).set(id, kind));
      setFailures(known => without(known, id));
      try {
        await write();
        return true;
      } catch (error) {
        setFailures(known => new Map(known).set(id, threadActionFailure(error)));
        return false;
      } finally {
        busy.current.delete(id);
        setPending(known => without(known, id));
      }
    };
    return {
      source,
      pending: id => pending.get(id),
      failure: id => failures.get(id),
      editable: thread => !isThreadMovedOrMoving(source, thread),
      setPinned: (id, pinned) => change(id, "pin", () => source.setThreadPinned!(id, pinned)),
      setArchived: (id, archived) => change(id, "archive", () => source.setThreadArchived!(id, archived)),
      setStatus: (id, status) => change(id, "status", () => source.setThreadWorkStatus!(id, status)),
      complete: id => change(id, "complete", async () => {
        await source.setThreadArchived!(id, true);
        // An archived thread counts as done without the mark.
        await source.setThreadWorkStatus?.(id, "done").catch(() => {});
      }),
      rename: setRenaming,
      remove: setRemoving,
      fork: setForking,
      reattach: id => reattach.get(id),
      openProjectSettings: () => openSettings.current(),
    };
  }, [source, pending, failures, reattach]);

  const forked = (from: ThreadId) => (id: ThreadId, { draft, reattach: names }: ForkStart, archive: boolean) => {
    setForking(null);
    if (names.length > 0) setReattach(known => new Map(known).set(id, names));
    onForked(id, draft);
    if (archive) void actions.setArchived(from, true);
  };

  return (
    <Context.Provider value={actions}>
      {children}
      {renaming && <RenameDialog source={source} thread={renaming} onClose={() => setRenaming(null)} />}
      {forking && <ForkDialog source={source} request={forking} onClose={() => setForking(null)} onForked={forked(forking.thread.id)} />}
      {removing && <DeleteDialog source={source} thread={removing} onClose={() => setRemoving(null)} onDeleted={onDeleted} />}
    </Context.Provider>
  );
}

function without<T>(map: ReadonlyMap<ThreadId, T>, id: ThreadId): ReadonlyMap<ThreadId, T> {
  if (!map.has(id)) return map;
  const next = new Map(map);
  next.delete(id);
  return next;
}

function RenameDialog({ source, thread, onClose }: { source: BosunDataSource; thread: ThreadSummary; onClose: () => void }) {
  const shown = threadTicket(thread) ?? "";
  const [title, setTitle] = useState(thread.title);
  const [ticket, setTicket] = useState(shown);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const newTitle = titleEdit(title);
  const newTicket = ticketEdit(ticket);
  const tooLong = !newTitle.ok && newTitle.reason === "too_long";
  const problem = error ?? (newTicket.ok ? undefined : newTicket.text) ?? (tooLong ? TITLE_TOO_LONG : undefined);
  const note = problem ?? titleCounter(title);

  const save = async () => {
    if (saving || !newTitle.ok || !newTicket.ok) return;
    setSaving(true);
    setError(undefined);
    try {
      if (newTitle.title !== thread.title.trim()) await source.setThreadTitle!(thread.id, newTitle.title);
      // A ticket that only the title or the branch names stays theirs until the person changes it.
      if ((newTicket.ticket ?? "") !== shown) await source.setThreadTicketKey?.(thread.id, newTicket.ticket);
      onClose();
    } catch (failure) {
      setError(threadActionFailure(failure));
      setSaving(false);
    }
  };
  const edit = (set: (value: string) => void) => (value: string) => { set(value); setError(undefined); };

  return (
    <Modal
      id="thread-rename-dialog"
      title="重命名线程"
      busy={saving}
      onClose={onClose}
      footer={request => (
        <>
          <Button testId="thread-rename-cancel" label="取消" variant="tertiary" disabled={saving} onClick={request} />
          <Button testId="thread-rename-save" label="保存" busyLabel="正在保存…" variant="primary" busy={saving} disabled={!newTitle.ok || !newTicket.ok} onClick={() => void save()} />
        </>
      )}
    >
      {source.setThreadTicketKey && (
        <Field id="thread-ticket-input" label="Ticket 编号（可选）" placeholder="例如 BOS-412，留空清除" mono value={ticket} disabled={saving} onChange={edit(setTicket)} onSubmit={() => void save()} />
      )}
      <Field id="thread-rename-input" label="标题" autoFocus value={title} disabled={saving} onChange={edit(setTitle)} onSubmit={() => void save()} />
      {note && <p className="thread-rename-note" data-testid="thread-rename-note" data-problem={problem !== undefined || undefined}>{note}</p>}
    </Modal>
  );
}

function DeleteDialog({ source, thread, onClose, onDeleted }: {
  source: BosunDataSource; thread: ThreadSummary; onClose: () => void; onDeleted: (id: ThreadId) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<Exclude<ThreadDeleteOutcome, "deleted">>();
  const final = failure !== undefined && !canRetryDelete(failure);
  const machine = source.machines().find(m => m.id === thread.location.machineId);
  const confirm = async () => {
    setDeleting(true);
    setFailure(undefined);
    try {
      await source.deleteThread!(thread.id);
      onDeleted(thread.id);
      onClose();
    } catch (error) {
      setFailure(threadDeleteFailure(error));
      setDeleting(false);
    }
  };
  return (
    <Modal
      id="thread-delete-dialog"
      title={`永久删除“${thread.title.trim() || "线程"}”？`}
      busy={deleting}
      onClose={onClose}
      footer={request => (
        <>
          <Button testId="thread-delete-cancel" label={final ? "关闭" : "取消"} variant="tertiary" disabled={deleting} onClick={request} />
          {!final && (
            <Button testId="thread-delete-confirm" label={failure ? "重试删除" : "删除线程"} busyLabel="正在删除…" variant="danger" busy={deleting} onClick={() => void confirm()} />
          )}
        </>
      )}
    >
      <Bullets
        lines={threadDeleteLines({
          imported: thread.imported === true,
          scratch: thread.location.workspaceMode === "scratch",
          scratchManaged: machine?.supportsScratchDirectories === true,
        })}
      />
      {failure && <ErrorLine testId="thread-delete-error">{threadDeleteMessages[failure]}</ErrorLine>}
    </Modal>
  );
}
