import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { threadMarkdown, type ThreadSummary } from "@bosun/client-core";
import { ChevronDown, ChevronRight, MoreHorizontal, Trash2 } from "lucide-react";
import { shortcutHint } from "../state/shortcuts.ts";
import { useThreadActions } from "./ThreadActions.tsx";
import { threadTaskStatus } from "./sidebar-model.ts";
import "../styles/thread-menu.css";

function Entry({ id, label, hint, danger, disabled, expanded, onPress }: {
  id: string; label: string; hint?: string; danger?: boolean; disabled?: boolean;
  /** Set for an entry that opens more entries below it. */
  expanded?: boolean;
  onPress: () => void;
}) {
  return (
    <button type="button" role="menuitem" data-testid={id} data-danger={danger || undefined} aria-expanded={expanded} disabled={disabled} onClick={onPress}>
      {danger && <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />}
      <span className="truncate">{label}</span>
      {hint && <kbd>{hint}</kbd>}
      {expanded !== undefined && (expanded ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />)}
    </button>
  );
}

/** The "…" menu of a thread, in a sidebar row and in the top bar. It has an entry only for what can be done here. */
export function ThreadMenuButton({ thread, triggerVariant, controlledOpen, onOpenChange, onFindInThread, onMove, onLink }: {
  thread: ThreadSummary;
  triggerVariant: "title" | "bar" | "row";
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onFindInThread?: () => void;
  onMove?: () => void;
  onLink?: () => void;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlledOpen ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(setOpen);
  latest.current = setOpen;
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) latest.current(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") latest.current(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const trigger = { type: "button" as const, "aria-expanded": open, "aria-haspopup": "menu" as const };
  return (
    <div ref={root} className="thread-menu-root">
      {triggerVariant === "title" ? (
        <button {...trigger} data-testid="chrome-thread-title" className="bosun-crumb-title" onClick={() => setOpen(!open)}>
          <span className="truncate">{thread.title}</span>
          <ChevronDown size={14} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
        </button>
      ) : (
        <button
          {...trigger}
          data-testid={triggerVariant === "bar" ? "chrome-thread-menu" : `row-menu:${thread.id}`}
          aria-label={`${thread.title} 的更多操作`}
          className={triggerVariant === "row" ? "bosun-sidebar-quick-btn" : "bosun-chrome-icon-btn"}
          onClick={event => {
            event.stopPropagation();
            setOpen(!open);
          }}
        >
          <MoreHorizontal size={triggerVariant === "row" ? 15 : 16} strokeWidth={1.8} />
        </button>
      )}
      {open && (
        <div role="menu" className="thread-menu" data-testid="thread-menu-popover" data-align={triggerVariant === "title" ? "start" : "end"} onClick={event => event.stopPropagation()}>
          <Entries {...{ thread, onFindInThread, onMove, onLink }} close={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

function Entries({ thread, onFindInThread, onMove, onLink, close }: {
  thread: ThreadSummary; close: () => void;
  onFindInThread: (() => void) | undefined; onMove: (() => void) | undefined; onLink: (() => void) | undefined;
}) {
  const actions = useThreadActions();
  const [copyOpen, setCopyOpen] = useState(false);
  const { id, archived } = thread;
  const source = actions?.source;
  const editable = actions?.editable(thread) === true;
  const pending = actions?.pending(id);
  const failure = actions?.failure(id);
  const fixed = pending !== undefined || source?.connection() !== "connected";
  const taskStatus = threadTaskStatus(thread, source?.subtasks().filter(subtask => subtask.parentThreadId === id));
  const items = source?.thread(id)?.items ?? [];
  const mark = thread.workStatus?.value;

  const then = (run: () => void) => () => { close(); run(); };
  /** The menu stays open for a change that was not kept, and says why. */
  const change = (run: () => Promise<boolean>) => () => void run().then(kept => { if (kept) close(); });
  const copy = (testId: string, label: string, text: string) => text.trim() !== "" && (
    <Entry key={testId} id={testId} label={label} onPress={then(() => void navigator.clipboard?.writeText(text).catch(() => {}))} />
  );
  const statuses = source?.setThreadWorkStatus && editable && !archived && !thread.imported ? [
    taskStatus !== "todo" && mark !== "todo" && { id: "thread-status-todo-btn", label: "标记为待做", to: "todo" as const },
    taskStatus !== "review" && mark !== "review" && { id: "thread-status-review-btn", label: "标记为待验收", to: "review" as const },
    mark !== undefined && { id: "thread-status-clear-btn", label: "恢复默认状态", to: null },
  ].filter(status => !!status) : [];

  const groups: ReactNode[][] = [
    [
      onFindInThread && <Entry key="find" id="thread-find-btn" label="在会话中查找" hint={shortcutHint("find")} onPress={then(onFindInThread)} />,
      source?.markThreadRead && thread.unread > 0 && <Entry key="read" id="thread-mark-read-btn" label="标为已读" onPress={then(() => void source.markThreadRead!(id))} />,
      source?.setThreadPinned && editable && (
        <Entry key="pin" id="thread-pin-btn" label={thread.pinned ? "取消置顶" : "置顶"} disabled={fixed} onPress={change(() => actions!.setPinned(id, !thread.pinned))} />
      ),
      source?.setThreadArchived && editable && !archived && !thread.imported && (
        <Entry key="complete" id="thread-complete-menu-btn" label="搞定" disabled={fixed} onPress={change(() => actions!.complete(id))} />
      ),
      ...statuses.map(status => <Entry key={status.id} id={status.id} label={status.label} disabled={fixed} onPress={change(() => actions!.setStatus(id, status.to))} />),
    ],
    [
      source?.setThreadTitle && editable && !thread.imported && (
        <Entry key="rename" id="thread-rename-btn" label="重命名" disabled={fixed} onPress={then(() => actions!.rename(thread))} />
      ),
      onLink && <Entry key="link" id="thread-link-btn" label="关联线程" onPress={then(onLink)} />,
      onMove && <Entry key="move" id="thread-move-btn" label="换台机器继续" onPress={then(onMove)} />,
    ],
    [
      <Entry key="copy" id="thread-copy-submenu-btn" label="复制" expanded={copyOpen} onPress={() => setCopyOpen(!copyOpen)} />,
      copyOpen && (
        <div key="copies" className="thread-menu__more" data-testid="thread-copy-submenu">
          {copy("thread-copy-title-btn", "复制标题", thread.title)}
          {copy("thread-copy-path-btn", "复制工作目录", thread.location.path)}
          {copy("thread-copy-id-btn", "复制线程 ID", id)}
          {items.length > 0 && copy("thread-copy-md-btn", "复制对话 Markdown", threadMarkdown(thread.title, items))}
        </div>
      ),
      actions && (thread.location.projectId || thread.location.path) && (
        <Entry key="project" id="thread-project-settings-btn" label="项目设置" onPress={then(actions.openProjectSettings)} />
      ),
    ],
    [
      source?.setThreadArchived && editable && (
        <Entry
          key="archive"
          id="thread-archive-btn"
          label={pending === "archive" ? (archived ? "正在取消归档…" : "正在归档…") : archived ? "取消归档" : "归档"}
          disabled={fixed}
          onPress={change(() => actions!.setArchived(id, !archived))}
        />
      ),
      source?.deleteThread && source.canDeleteThread?.(id) && (
        <Entry key="delete" id="thread-delete-btn" label="删除线程" danger onPress={then(() => actions!.remove(thread))} />
      ),
    ],
  ];
  return (
    <>
      {groups.map(group => group.filter(Boolean)).filter(group => group.length > 0).map((group, index) => (
        <div key={index} role="group">{group}</div>
      ))}
      {failure && <p role="alert" data-testid="thread-menu-error">{failure}</p>}
    </>
  );
}
