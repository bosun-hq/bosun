import React, { useState } from "react";
import type { NoticeItem } from "@bosun/client-core";
import type { WarningsRow } from "../timeline/work.ts";
import { Icon } from "./Icon.tsx";
import { Spinner } from "./kit.tsx";

/** Something the machine says about the run: one quiet line, or a card when it stopped the work or needs the person. */
export function Notice({ item, working }: { item: NoticeItem; /** The run it was written in may still go on. */ working: boolean }) {
  if (item.quiet) {
    return (
      <div className="notice-line" data-testid={`notice-line:${item.id}`} data-tone={item.tone}>
        {item.tone === "warning" && <Icon name="alert" size={14} color="var(--warning-fg)" />}
        <span>{item.title}</span>
      </div>
    );
  }
  // The retries are over once the run is.
  const over = item.code === "runtime_auth_retry" && !working;
  return (
    <div className="notice-card" data-testid={`notice:${item.id}`} data-tone={item.tone} role={item.tone === "danger" ? "alert" : undefined}>
      {item.busy ? <Spinner size={16} /> : <Icon name={item.tone === "danger" || item.tone === "warning" ? "alert" : "info"} size={16} />}
      <div>
        <b>{over ? "运行时登录验证失败（重试已结束）" : item.title}</b>
        {item.body && <p>{over ? "请检查这台机器上的登录状态或代理凭据，重新登录后再发送。" : item.body}</p>}
        {item.detail && <Original text={item.detail} />}
      </div>
    </div>
  );
}

/** What a program wrote itself, for whoever wants to look it up. */
export function Original({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="original">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起详情" : "详情"}</button>
      {open && <pre>{text}</pre>}
    </div>
  );
}

/** What an agent warned about by itself, on one line that opens. */
export function Warnings({ row }: { row: WarningsRow }) {
  const [open, setOpen] = useState(false);
  const [only] = row.lines;
  return (
    <div className="notice-warnings" data-testid={row.id}>
      <button type="button" className="notice-line" aria-expanded={open} onClick={() => setOpen(on => !on)}>
        <Icon name="alert" size={14} color="var(--warning-fg)" />
        <span className="truncate">{row.lines.length === 1 ? only!.text : `${row.lines.length} 条${row.config ? "配置" : ""}警告`}</span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
      </button>
      {open && (
        <ul>
          {row.lines.map(({ text, count }) => <li key={text}>{text}{count > 1 && <small>{count} 次</small>}</li>)}
        </ul>
      )}
    </div>
  );
}
