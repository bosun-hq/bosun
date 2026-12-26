// A fenced code block in a message: a bordered box with a 30px header (the language as people write it on the left, 自动换行
// and 复制 on the right), syntax colours, and a horizontal scroll while lines are not wrapped. Without a language there is no
// header: the buttons float over the top right corner while the pointer is on the block.
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { codeLanguageLabel, countLines, highlightCode, takeLines } from "./code-highlight.ts";

/** A block of more than COLLAPSE_AFTER lines shows its first COLLAPSED_LINES until it is opened. */
export const COLLAPSE_AFTER = 30;
export const COLLAPSED_LINES = 20;

/** A short answer to a press ("copied"), gone after 1.5 s. */
export function useFlash<T>(): [T | null, (value: T) => void] {
  const [value, setValue] = useState<T | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [value, next => {
    setValue(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setValue(null), 1500);
  }];
}

export async function copyText(text: string): Promise<void> {
  if (!navigator.clipboard) throw new Error("no clipboard");
  await navigator.clipboard.writeText(text);
}

export function CodeBlock({ code, language = "", live = false, streaming = false }: {
  code: string;
  language?: string;
  /** The reply is still writing this block. */
  live?: boolean;
  streaming?: boolean;
}) {
  const id = useId();
  const [wrapped, setWrapped] = useState(false);
  // What was written in front of the reader stays open: only a block that arrives complete starts collapsed.
  const [opened, setOpened] = useState(streaming);
  const [result, flash] = useFlash<"copied" | "failed">();
  const runs = useMemo(() => highlightCode(code, language, { live, key: id }), [code, language, live, id]);
  const lines = useMemo(() => countLines(code), [code]);
  const collapsed = lines > COLLAPSE_AFTER && !opened;
  const shown = useMemo(() => (collapsed ? takeLines(runs, COLLAPSED_LINES) : runs), [runs, collapsed]);
  const labelled = !!language.trim();
  const copyLabel = result === "copied" ? "已复制" : result === "failed" ? "无法复制" : "复制代码";
  const wrapLabel = wrapped ? "取消自动换行" : "自动换行";
  const actions = (
    <div className="code-block__actions">
      <button type="button" aria-label={wrapLabel} title={wrapLabel} aria-pressed={wrapped} onClick={() => setWrapped(!wrapped)}>
        <Icon name="wrap" size={14} />
      </button>
      <button
        type="button"
        aria-label={copyLabel}
        title={copyLabel}
        {...(result ? { "data-result": result } : {})}
        onClick={() => void copyText(code).then(() => flash("copied"), () => flash("failed"))}
      >
        <Icon name={result === "copied" ? "check" : result === "failed" ? "alert" : "copy"} size={14} />
      </button>
      <span className="sr-only" role="status">{result ? copyLabel : ""}</span>
    </div>
  );
  return (
    <div className={labelled ? "code-block" : "code-block code-block--bare"} data-testid="code-block">
      {labelled && (
        <div className="code-block__head">
          <span className="truncate">{codeLanguageLabel(language)}</span>
          {actions}
        </div>
      )}
      <pre className="code-block__pre" data-wrapped={wrapped}>
        <code>
          {shown.map((run, i) => (run.kind ? <span key={i} className={`syntax-${run.kind}`}>{run.text}</span> : run.text))}
        </code>
      </pre>
      {lines > COLLAPSE_AFTER && (
        <button type="button" className="code-block__more" aria-expanded={!collapsed} onClick={() => setOpened(collapsed)}>
          {collapsed ? `展开（${lines} 行）` : "收起"}
        </button>
      )}
      {!labelled && code && actions}
    </div>
  );
}
