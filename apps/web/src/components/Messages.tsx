import { useState, type ReactNode } from "react";
import {
  formatBytes, messageTimeParts, type AssistantItem, type SubtaskItem, type ThreadId, type UserItem,
} from "@bosun/client-core";

import { copyText, useFlash } from "../markdown/CodeBlock.tsx";
import { Icon } from "./Icon.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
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

const Time = ({ ts, from }: { ts: number; from?: string }) => {
  const time = messageTimeParts(ts);
  return time && <span className="msg-time" title={[from, time.full].filter(Boolean).join(" · ")}>{time.compact}</span>;
};

/** What the user said, on the right. `last`: the newest message keeps its actions in view. */
export function UserMessage({ item, last }: { item: UserItem; last: boolean }) {
  return (
    <div className="msg msg--user">
      {item.steer && <span className="msg-chip msg-chip--steer">插话</span>}
      {item.md && <div className="user-bubble"><MarkdownBody markdown={item.md} /></div>}
      {!!item.attachments?.length && (
        <div className="msg-chips">
          {item.attachments.map(file => (
            <span key={file.id} className="msg-chip"><span className="truncate">{file.name}{file.bytes > 0 && ` · ${formatBytes(file.bytes)}`}</span></span>
          ))}
        </div>
      )}
      <div className="msg-footer">
        <span className="msg-actions" data-shown={last || undefined}>
          <Time ts={item.ts} {...(item.from ? { from: item.from } : {})} />
          {item.md && <CopyAction md={item.md} />}
        </span>
      </div>
    </div>
  );
}

/**
 * What the agent said. Only the answer that ends a turn has a footer (`footer`); while the turn goes on (`open`) its line is
 * reserved, so nothing moves when it ends.
 */
export function AssistantMessage({ item, live, footer, open, last, meta, warning }: {
  item: AssistantItem;
  /** The text still arrives. */
  live: boolean;
  footer: boolean;
  open: boolean;
  last: boolean;
  /** "Mac mini · Claude Code" */
  meta?: string;
  warning?: ReactNode;
}) {
  const empty = !item.md.trim();
  const notes = <>{item.interrupted && <span className="msg-warning">已停止生成</span>}{warning && <span className="msg-warning">{warning}</span>}</>;
  return (
    <div className="msg msg--assistant" {...(live ? { "data-testid": `assistant-streaming:${item.id}` } : {})}>
      {live && !empty && <span className="msg-live" aria-hidden="true" />}
      {empty && live ? <ThinkingLine /> : <MarkdownBody markdown={item.md} streaming={live} />}
      {footer ? (
        <div className="msg-footer">
          {!open && meta && <span className="msg-meta">{meta}</span>}
          {notes}
          {!open && (
            <span className="msg-actions" data-shown={last || undefined}>
              {item.md && <CopyAction md={item.md} />}
              <Time ts={item.ts} />
            </span>
          )}
        </div>
      ) : (item.interrupted || warning) && <div className="msg-footer">{notes}</div>}
    </div>
  );
}

const FOLD_LINES = 10;
const folds = (md: string) => md.split("\n").length > FOLD_LINES || md.length > 800;

/** The outcome of a subtask. It reaches the agent as a message, but the user did not write it. */
export function TaskResult({ item, md, title, task, onOpenThread }: {
  item: UserItem;
  md: string;
  /** "子任务“…”的结果" */
  title: string;
  task?: SubtaskItem;
  onOpenThread?: (id: ThreadId) => void;
}) {
  const [open, setOpen] = useState(false);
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
    <div className="task-result" data-testid={`task-result:${item.id}`}>
      {thread && onOpenThread
        ? <button type="button" className="task-result__head" onClick={() => onOpenThread(thread)}>{head}</button>
        : <div className="task-result__head">{head}</div>}
      <div className="task-result__body" data-folded={(folds(md) && !open) || undefined}>
        <MarkdownBody markdown={md || "（没有返回内容）"} size="card" />
      </div>
      <div className="msg-footer">
        {folds(md) && <button type="button" className="msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起" : "展开"}</button>}
        <CopyAction md={md} />
      </div>
    </div>
  );
}
