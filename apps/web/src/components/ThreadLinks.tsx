import React, { useEffect, useRef, useState } from "react";
import { Check, Link2, X } from "lucide-react";
import {
  isThreadHandedOver,
  keepsLinks,
  linkedThreads,
  matchesAll,
  MAX_THREAD_LINKS,
  projectSource,
  queryWords,
  WORK_TASK_STATUS_LABEL,
  type BosunDataSource,
  type ProjectHome,
  type ProjectHomes,
  type ThreadId,
  type ThreadSummary,
  type WorkTaskStatus,
} from "@bosun/client-core";
import { composes } from "./composing.ts";
import { SearchInput } from "./FormControls.tsx";
import { Menu } from "./Menu.tsx";
import { useWorkTasks } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import { ActionButton } from "./kit.tsx";

/** The threads of a project that can be linked. Its main chat already knows them all. */
export function linkableThreads(source: BosunDataSource, homes: ProjectHomes, home: ProjectHome | undefined): ThreadSummary[] {
  if (!home?.chat || !source.linkThread) return [];
  return projectSource(source, homes, home.key).threads()
    .filter(t => t.role !== "project" && !isThreadHandedOver(t))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** What a thread can be linked to. Empty when it cannot be linked at all. */
export function linkChoices(source: BosunDataSource, homes: ProjectHomes, thread: ThreadSummary | null | undefined): ThreadSummary[] {
  if (!thread || thread.role === "project" || isThreadHandedOver(thread) || source.threadMove?.(thread.id)) return [];
  const own = keepsLinks(source, thread);
  return linkableThreads(source, homes, homes.ofThread(thread.id)).filter(t => t.id !== thread.id && (own || keepsLinks(source, t)));
}

function useStatusOf(source: BosunDataSource): (thread: ThreadSummary) => WorkTaskStatus {
  const status = new Map(useWorkTasks(source).map(task => [task.threadId, task.status]));
  return thread => status.get(thread.id) ?? "done";
}

/** The threads linked to this one, in a menu of the line under the thread's header. */
export function LinkedThreads({
  source,
  threadId,
  onOpenThread,
}: {
  source: BosunDataSource;
  threadId: ThreadId;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  const linked = linkedThreads(source.threads(), threadId);
  return linked.length > 0 ? <LinkedList source={source} linked={linked} {...(onOpenThread ? { onOpenThread } : {})} /> : null;
}

function LinkedList({ source, linked, onOpenThread }: { source: BosunDataSource; linked: ThreadSummary[]; onOpenThread?: (threadId: ThreadId) => void }) {
  const statusOf = useStatusOf(source);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={button} type="button" className="thread-strip__item" data-testid="thread-links" aria-haspopup="menu" aria-expanded={open}
        aria-label={`关联的线程，${linked.length} 个`} title={linked.map(thread => thread.title).join("\n")} onClick={() => setOpen(!open)}
      >
        <Link2 size={14} strokeWidth={1.8} aria-hidden="true" />
        <span className="thread-strip__label">关联</span>
        <span className="tabular">{linked.length}</span>
      </button>
      {open && (
        <Menu
          label="关联的线程" testId="thread-links-menu" width={300} anchor={button} onClose={() => setOpen(false)}
          items={linked.map(thread => ({
            id: `thread-link:${thread.id}`, label: thread.title, note: WORK_TASK_STATUS_LABEL[statusOf(thread)],
            disabled: !onOpenThread, onSelect: () => onOpenThread?.(thread.id),
          }))}
        />
      )}
    </>
  );
}

function linkError(reason: unknown): string {
  const code = (reason as { code?: string } | null)?.code;
  if (code === "too_large") return `一个线程最多关联 ${MAX_THREAD_LINKS} 个线程。`;
  if (code === "disconnected" || code === "offline") return "连接断开了，请重试。";
  if (code === "unsupported") return "机器上的 Bosun 版本不支持关联，请先升级。";
  return "没有保存，请重试。";
}

/** Picks the threads that a thread is linked to. Each choice counts at once. */
export function LinkThreadsDialog({
  source,
  choices,
  linked,
  note,
  onChange,
  onClose,
}: {
  source: BosunDataSource;
  choices: readonly ThreadSummary[];
  linked: ReadonlySet<ThreadId>;
  note?: string | null;
  onChange: (threadId: ThreadId, linked: boolean) => void | Promise<void>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  // The list does not move under the finger while links are added and removed.
  const [first] = useState(linked);
  const dialog = useRef<HTMLDivElement>(null);
  const statusOf = useStatusOf(source);
  useModalFocus(dialog);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !composes(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const words = queryWords(query);
  const shown = [...choices.filter(t => first.has(t.id)), ...choices.filter(t => !first.has(t.id))]
    .filter(t => matchesAll(words, [t.title]));
  const toggle = async (thread: ThreadSummary) => {
    const next = !linked.has(thread.id);
    setError(null);
    if (next && linked.size >= MAX_THREAD_LINKS) return setError(linkError({ code: "too_large" }));
    try {
      await onChange(thread.id, next);
    } catch (reason) {
      setError(linkError(reason));
    }
  };

  return (
    <div
      className="bosun-modal-backdrop"
      data-testid="link-threads-dialog"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialog} className="bosun-modal" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="link-threads-title">
        <header className="bosun-modal__head">
          <h2 id="link-threads-title" className="bosun-modal__title">关联线程</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={onClose}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body">
          <p className="bosun-new-project__caption">智能体会看到关联线程的名称、状态和结论，看不到对话。</p>
          <div className="bosun-folders">
            <div className="bosun-link-threads__search">
              <SearchInput
                variant="compact"
                testId="link-threads-search"
                clearTestId="link-threads-search-clear"
                clearLabel="清空搜索"
                ariaLabel="搜索线程"
                placeholder="搜索线程"
                value={query}
                onChange={setQuery}
              />
            </div>
            <ul className="bosun-folders__list">
              {shown.map(thread => {
                const status = statusOf(thread);
                const on = linked.has(thread.id);
                return (
                  <li key={thread.id}>
                    <ActionButton
                      type="button"
                      className="bosun-folders__row"
                      aria-pressed={on}
                      data-testid={`link-choice:${thread.id}`}
                      onClick={() => toggle(thread)}
                    >
                      <TaskStatusIcon status={status} size={16} />
                      <span className="bosun-folders__two">
                        <span className="truncate">{thread.title}</span>
                        <small className="truncate">{WORK_TASK_STATUS_LABEL[status]} · {thread.location.machineName}</small>
                      </span>
                      {on && <Check size={16} strokeWidth={2} aria-hidden="true" />}
                    </ActionButton>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="bosun-folders__note">没有找到线程。</li>}
            </ul>
          </div>
          {(error || note) && (
            <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="link-threads-note">{error ?? note}</p>
          )}
        </div>
        <footer className="bosun-modal__foot">
          <button type="button" className="btn btn--primary" data-testid="link-threads-done" onClick={onClose}>完成</button>
        </footer>
      </div>
    </div>
  );
}

/** Links an existing thread. */
export function ThreadLinksDialog({
  source,
  homes,
  threadId,
  onClose,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  threadId: ThreadId;
  onClose: () => void;
}) {
  const threads = source.threads();
  const linked = linkedThreads(threads, threadId);
  const thread = threads.find(t => t.id === threadId);
  const offline = !source.machines().find(m => m.id === thread?.location.machineId)?.online;
  return (
    <LinkThreadsDialog
      source={source}
      // A linked thread can always be unlinked here, also when it left the project since.
      choices={[...linked, ...linkChoices(source, homes, thread).filter(t => !linked.includes(t))]}
      linked={new Set(linked.map(t => t.id))}
      note={offline ? `${thread?.location.machineName ?? "这台机器"} 离线，上线后智能体才会知道。` : null}
      onChange={(other, on) => source.linkThread!(threadId, other, on)}
      onClose={onClose}
    />
  );
}
