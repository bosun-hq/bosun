import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  FORK_COPY, messageQuote, messageTimeParts, type DraftQuote, type AssistantItem, type SubtaskItem, type ThreadId, type UserItem,
} from "@bosun/client-core";

import { copyText, useFlash } from "../markdown/CodeBlock.tsx";
import { QaText, type Asked } from "./Answered.tsx";
import { Icon } from "./Icon.tsx";
import { MessageFiles } from "./Pictures.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { Original } from "./Notices.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { selectedIn, selectionQuote, useMessageMenu } from "./message-menu.tsx";
import { LiveMarkdown, type FollowText } from "./LiveMarkdown.tsx";
import { ThinkingLine } from "./ToolCalls.tsx";

function CopyAction({ md }: { md: string }) {
  const [result, flash] = useFlash<"copied" | "failed">();
  const label = result === "copied" ? "已复制" : result === "failed" ? "无法复制" : "复制";
  return (
    <button
      type="button"
      className="msg-action"
      aria-label={label}
      title={label}
      {...(result ? { "data-result": result } : {})}
      onClick={() => void copyText(md).then(() => flash("copied"), () => flash("failed"))}
    >
      <Icon name={result === "copied" ? "check" : result === "failed" ? "alert" : "copy"} size={13} />
    </button>
  );
}

export type OnQuote = (quote: DraftQuote) => void;

function QuoteAction({ item, onQuote }: { item: { id: string; md: string }; onQuote: OnQuote }) {
  return (
    <button type="button" className="msg-action" aria-label="引用到输入框" title="引用到输入框" onClick={() => onQuote(messageQuote(item))}>
      <Icon name="quote" size={13} />
    </button>
  );
}

/** Starts a new thread from the message. `restart` writes it anew, which only the message that began a turn offers. */
export type OnFork = (itemId: string, restart: boolean) => void;

function ForkActions({ itemId, onFork, restarts }: { itemId: string; onFork: OnFork; restarts?: boolean }) {
  const action = (restart: boolean) => {
    const label = restart ? FORK_COPY.restart : FORK_COPY.fork;
    return (
      <button type="button" className="msg-action" aria-label={label} title={label} data-testid={`msg-${restart ? "restart" : "fork"}:${itemId}`} onClick={() => onFork(itemId, restart)}>
        <Icon name={restart ? "refresh" : "branch"} size={13} />
      </button>
    );
  };
  return <>{action(false)}{restarts && action(true)}</>;
}

/** Offers to quote the text that is selected in one message. */
function QuoteSelection({ itemId, within, onQuote }: { itemId: string; within: RefObject<HTMLElement | null>; onQuote: OnQuote }) {
  const [text, setText] = useState("");
  useEffect(() => {
    const read = () => setText(selectedIn(within.current));
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [within]);
  if (!text) return null;
  return (
    <button
      type="button"
      className="kit-btn kit-btn--secondary kit-btn--compact msg-quote-selection"
      // A press would otherwise take the selection away first.
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onQuote(selectionQuote(itemId, text));
        document.getSelection()?.removeAllRanges();
      }}
    >
      引用选中文字
    </button>
  );
}

const Time = ({ ts, from }: { ts: number; from?: string }) => {
  const time = messageTimeParts(ts);
  return time && <span className="msg-time" title={[from, time.full].filter(Boolean).join(" · ")}>{time.compact}</span>;
};

/** "来自产物 · 投票 v2": the version stays in view when the title is cut. */
function ArtifactChip({ label: [from, title, version], onOpen }: { label: readonly [string, string | undefined, string]; onOpen: (() => void) | undefined }) {
  const text = <><span>{from}{" · "}</span>{title && <span className="truncate">{title}</span>}<span>{title && "\u00a0"}{version}</span></>;
  return onOpen
    ? <button type="button" className="msg-chip msg-chip--artifact" data-testid="user-via-artifact" onClick={onOpen}>{text}</button>
    : <span className="msg-chip msg-chip--artifact" data-testid="user-via-artifact">{text}</span>;
}

/** Pictures that were sent together all have this size. One alone keeps its shape. */
const SEVERAL = { width: 172, height: 129 };
const SEVERAL_ON_PHONE = { width: 146, height: 110 };

/** What the user said, on the right. `last`: the newest message keeps its actions in view. */
export function UserMessage({ item, asked, last, phone = false, artifact, onQuote, onFork }: {
  item: UserItem;
  /** The questions that it answers. A copy or a quote takes them along. */
  asked?: Asked | undefined;
  last: boolean;
  phone?: boolean;
  /** The artifact whose page sent it. */
  artifact?: { label: readonly [string, string | undefined, string]; onOpen: (() => void) | undefined } | undefined;
  onQuote?: OnQuote | undefined;
  onFork?: OnFork | undefined;
}) {
  const text = useRef<HTMLDivElement>(null);
  const whole = asked ? { ...item, md: asked.text } : item;
  const { on, menu } = useMessageMenu({ item: whole, phone, onQuote, onFork, restarts: true });
  return (
    <div className="msg msg--user" data-testid={`msg-body:${item.id}`} {...on}>
      {menu}
      {item.steer && <span className="msg-chip msg-chip--steer">插话</span>}
      {artifact && <ArtifactChip {...artifact} />}
      {(asked || item.md) && <div className="user-bubble" ref={text}>{asked ? <QaText {...asked} /> : <MarkdownBody markdown={item.md} />}</div>}
      {onQuote && <QuoteSelection itemId={item.id} within={text} onQuote={onQuote} />}
      {!!item.attachments?.length && <MessageFiles itemId={item.id} files={item.attachments} frame={item.attachments.filter(file => file.kind === "image").length > 1 ? phone ? SEVERAL_ON_PHONE : SEVERAL : undefined} />}
      <div className="msg-footer">
        <span className="msg-actions" data-shown={last || undefined}>
          <Time ts={item.ts} {...(item.from ? { from: item.from } : {})} />
          {whole.md && <CopyAction md={whole.md} />}
          {onQuote && whole.md.trim() && <QuoteAction item={whole} onQuote={onQuote} />}
          {onFork && <ForkActions itemId={item.id} onFork={onFork} restarts />}
        </span>
      </div>
    </div>
  );
}

/**
 * What the agent said. Only the answer that ends a turn has a footer (`footer`); while the turn goes on (`open`) its line is
 * reserved, so nothing moves when it ends.
 */
export function AssistantMessage({ item, live, follow, footer, open, last, phone = false, meta, warning, onQuote, onFork }: {
  item: AssistantItem;
  /** The text still arrives. */
  live: boolean;
  /** Where that text comes from between two draws of the thread. */
  follow?: FollowText | undefined;
  footer: boolean;
  open: boolean;
  last: boolean;
  /** The menu opens as a sheet. */
  phone?: boolean;
  /** "Mac mini · Claude Code" */
  meta?: string;
  warning?: ReactNode;
  onQuote?: OnQuote | undefined;
  onFork?: OnFork | undefined;
}) {
  const text = useRef<HTMLDivElement>(null);
  const empty = !item.md.trim();
  const notes = <>{item.interrupted && <span className="msg-warning">已停止生成</span>}{warning && <span className="msg-warning">{warning}</span>}</>;
  // Only the answer that ends a turn has the actions of a message.
  const { on, menu } = useMessageMenu({ item, live: live || open, phone, onQuote, onFork });
  return (
    <div ref={text} className="msg msg--assistant" data-testid={`${live ? "assistant-streaming" : "msg-body"}:${item.id}`} {...on}>
      {menu}
      {live && !empty && <span className="msg-live" aria-hidden="true" />}
      {empty && live ? <ThinkingLine /> : live ? <LiveMarkdown markdown={item.md} follow={follow} /> : <MarkdownBody markdown={item.md} />}
      {onQuote && !live && <QuoteSelection itemId={item.id} within={text} onQuote={onQuote} />}
      {footer ? (
        <div className="msg-footer">
          {!open && meta && <span className="msg-meta">{meta}</span>}
          {notes}
          {!open && (
            <span className="msg-actions" data-shown={last || undefined}>
              {item.md && <CopyAction md={item.md} />}
              {onQuote && item.md.trim() && <QuoteAction item={item} onQuote={onQuote} />}
              {onFork && <ForkActions itemId={item.id} onFork={onFork} />}
              <Time ts={item.ts} />
            </span>
          )}
        </div>
      ) : (item.interrupted || warning) && <div className="msg-footer">{notes}</div>}
    </div>
  );
}

const FOLD_LINES = 10;
export const folds = (md: string) => md.split("\n").length > FOLD_LINES || md.length > 800;

/** The outcome of a subtask. It reaches the agent as a message, but the user did not write it. */
export function TaskResult({ item, md, original, title, task, phone = false, onOpenThread }: {
  item: UserItem;
  md: string;
  /** What the program wrote, when `md` explains it. */
  original?: string;
  /** "子任务“…”的结果" */
  title: string;
  task?: SubtaskItem;
  phone?: boolean;
  onOpenThread?: (id: ThreadId) => void;
}) {
  const [open, setOpen] = useState(false);
  const { on, menu } = useMessageMenu({ item: { id: item.id, md, ts: item.ts }, phone });
  const thread = task?.childThreadId;
  const place = task ? [task.machine, task.runtime].filter(Boolean).join(" · ") : "";
  const head = (
    <>
      {task && <RuntimeLogo runtime={task.runtime} size={14} />}
      <span className="task-result__title">{title}</span>
      {place && <span className="truncate">{place}</span>}
      {item.steer && <span>· 并入本轮</span>}
    </>
  );
  return (
    <div className="task-result" data-testid={`task-result:${item.id}`} {...on}>
      {menu}
      {thread && onOpenThread
        ? <button type="button" className="task-result__head" onClick={() => onOpenThread(thread)}>{head}</button>
        : <div className="task-result__head">{head}</div>}
      <div className="task-result__body" data-folded={(folds(md) && !open) || undefined}>
        <MarkdownBody markdown={md || "（没有返回内容）"} size="card" />
        {original && <Original text={original} />}
      </div>
      <div className="msg-footer">
        {folds(md) && <button type="button" className="msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起" : "展开"}</button>}
        <CopyAction md={md} />
      </div>
    </div>
  );
}
