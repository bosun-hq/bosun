import React, { useRef, useState, type HTMLAttributes } from "react";
import { forkMachine, forkPoints, threadMarkdown, type ThreadSummary } from "@bosun/client-core";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { shortcutHint } from "../state/shortcuts.ts";
import { Menu, useContextMenu, type MenuEntry, type MenuItems } from "./Menu.tsx";
import { useThreadActions } from "./ThreadActions.tsx";
import { threadTaskStatus } from "./sidebar-model.ts";
import "../styles/thread-menu.css";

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
  const button = useRef<HTMLButtonElement>(null);
  const items = useThreadMenu({ thread, onFindInThread, onMove, onLink });

  const trigger = { ref: button, type: "button" as const, "aria-expanded": open, "aria-haspopup": "menu" as const };
  return (
    <div className="thread-menu-root">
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
        <Menu
          label={`${thread.title} 的更多操作`} testId="thread-menu-popover" width={236} anchor={button}
          align={triggerVariant === "title" ? "start" : "end"} items={items()} onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/** What can be done with a thread, for its "…" button and its right-click. */
export function useThreadMenu({ thread, onFindInThread, onMove, onLink }: {
  thread: ThreadSummary;
  onFindInThread?: (() => void) | undefined;
  onMove?: (() => void) | undefined;
  onLink?: (() => void) | undefined;
}): () => MenuItems {
  const actions = useThreadActions();
  const latest = useRef(actions);
  latest.current = actions;
  return () => {
    const { id, archived } = thread;
    const source = actions?.source;
    const editable = actions?.editable(thread) === true;
    const pending = actions?.pending(id);
    const disabled = pending !== undefined || source?.connection() !== "connected";
    const items = source?.thread(id)?.items ?? [];
    const forkFrom = source?.forkThread && editable && forkMachine(thread, source.machines()) ? [...forkPoints(items, thread.running).keys()].at(-1) : undefined;
    const mark = thread.workStatus?.value;
    const taskStatus = threadTaskStatus(thread, source?.subtasks().filter(subtask => subtask.parentThreadId === id));

    /** The menu stays open for a change that was not kept, and says why. */
    const change = (run: () => Promise<boolean>) => async () => {
      if (await run()) return;
      // The reason is there after the next render.
      await new Promise(resolve => setTimeout(resolve));
      throw new Error(latest.current?.failure(id));
    };
    const copy = (testId: string, label: string, text: string): MenuEntry[] =>
      text.trim() === "" ? [] : [{ id: testId, label, onSelect: () => { void navigator.clipboard?.writeText(text).catch(() => {}); } }];
    const setStatus = (testId: string, label: string, to: "todo" | "review" | null): MenuEntry =>
      ({ id: testId, label, disabled, onSelect: change(() => actions!.setStatus(id, to)) });
    const marks = source?.setThreadWorkStatus !== undefined && editable && !archived && !thread.imported;

    return [
      onFindInThread && { id: "thread-find-btn", label: "在会话中查找", hint: shortcutHint("find"), onSelect: () => onFindInThread() },
      source?.markThreadRead !== undefined && thread.unread > 0 && { id: "thread-mark-read-btn", label: "标为已读", onSelect: () => { void source.markThreadRead!(id); } },
      source?.setThreadPinned !== undefined && editable
        && { id: "thread-pin-btn", label: thread.pinned ? "取消置顶" : "置顶", disabled, onSelect: change(() => actions!.setPinned(id, !thread.pinned)) },
      source?.setThreadArchived !== undefined && editable && !archived && !thread.imported
        && { id: "thread-complete-menu-btn", label: "搞定", disabled, onSelect: change(() => actions!.complete(id)) },
      marks && taskStatus !== "todo" && mark !== "todo" && setStatus("thread-status-todo-btn", "标记为待做", "todo"),
      marks && taskStatus !== "review" && mark !== "review" && setStatus("thread-status-review-btn", "标记为待验收", "review"),
      marks && mark !== undefined && setStatus("thread-status-clear-btn", "恢复默认状态", null),
      "rule",
      source?.setThreadTitle !== undefined && editable && !thread.imported
        && { id: "thread-rename-btn", label: "重命名", disabled, onSelect: () => actions!.rename(thread) },
      forkFrom !== undefined && { id: "thread-fork-btn", label: "从此会话分叉", onSelect: () => actions!.fork({ thread, item: forkFrom, restart: false }) },
      onLink && { id: "thread-link-btn", label: "关联线程", onSelect: () => onLink() },
      onMove && { id: "thread-move-btn", label: "换台机器继续", onSelect: () => onMove() },
      "rule",
      {
        id: "thread-copy-submenu-btn",
        label: "复制",
        items: [
          ...copy("thread-copy-title-btn", "复制标题", thread.title),
          ...copy("thread-copy-path-btn", "复制工作目录", thread.location.path),
          ...copy("thread-copy-id-btn", "复制线程 ID", id),
          ...(items.length > 0 ? copy("thread-copy-md-btn", "复制对话 Markdown", threadMarkdown(thread.title, items)) : []),
        ],
      },
      actions && (thread.location.projectId || thread.location.path) ? { id: "thread-project-settings-btn", label: "项目设置", onSelect: () => actions.openProjectSettings() } : null,
      "rule",
      source?.setThreadArchived !== undefined && editable && {
        id: "thread-archive-btn",
        label: pending === "archive" ? (archived ? "正在取消归档…" : "正在归档…") : archived ? "取消归档" : "归档",
        disabled,
        onSelect: change(() => actions!.setArchived(id, !archived)),
      },
      source?.deleteThread !== undefined && source.canDeleteThread?.(id) === true
        && { id: "thread-delete-btn", label: "删除线程", icon: "trash", danger: true, onSelect: () => actions!.remove(thread) },
    ];
  };
}

/** A sidebar row of a thread. A right-click opens the menu of its "…" button at the pointer. */
export function ThreadRowShell({ thread, className = "", children, ...rest }: { thread: ThreadSummary } & HTMLAttributes<HTMLDivElement>) {
  const items = useThreadMenu({ thread });
  const { on, open, menu } = useContextMenu({ label: `${thread.title} 的更多操作`, testId: "thread-menu-popover", width: 236, items });
  return (
    <div {...rest} {...on} className={`${className}${open ? " bosun-sidebar-thread-shell--menu-open" : ""}`} onContextMenu={event => { rest.onContextMenu?.(event); on.onContextMenu!(event); }}>
      {children}
      {menu}
    </div>
  );
}
