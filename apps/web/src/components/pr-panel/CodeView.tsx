import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { github, parseUnifiedDiffText, type UnifiedFileDiff } from "@bosun/client-core";
import { composes } from "../composing.ts";
import { DiffView } from "../DiffView.tsx";
import { Icon } from "../Icon.tsx";
import { CopyButton } from "../kit.tsx";
import { SegmentedControl } from "../Primitives.tsx";
import { Loading, MoreRows, OutLink, RetryButton, SectionState } from "./parts.tsx";
import type { PrPanelContext } from "./usePrPanel.ts";

const MODES = [{ id: "unified", label: "统一" }, { id: "split", label: "分栏" }] as const;
const WIDTHS = ["52%", "70%", "40%", "64%", "58%", "34%", "72%", "46%"];

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function DiffBody({ ctx, body, file, mode }: { ctx: PrPanelContext; body: github.CodeBody; file: github.FileRow; mode: github.CodeMode }) {
  const patch = body.kind === "patch" ? body.patch : undefined;
  const diff = useMemo<(UnifiedFileDiff & { truncated: boolean }) | undefined>(() => {
    if (patch === undefined) return undefined;
    const { lines, added, removed, truncated } = parseUnifiedDiffText(patch);
    return { path: file.path, kind: file.kind === "added" ? "add" : file.kind === "removed" ? "delete" : "update", lines, added, removed, truncated };
  }, [patch, file.path, file.kind]);
  const url = github.filesUrl(ctx.target);
  const say = (testId: string, content: ReactNode) => <p className="pr-note pr-code__note" data-testid={testId}>{content}</p>;
  switch (body.kind) {
    case "loading": return <Loading testId="pr-code:diff-loading" widths={WIDTHS} />;
    case "error": return <div className="pr-failed pr-code__note" role="alert" data-testid="pr-code:error"><span className="pr-note">无法读取这个文件的差异</span><RetryButton testId="pr-code:retry" onRetry={() => ctx.retry("diff")} /></div>;
    case "too_large": return say("pr-code:too-large", <OutLink href={url} testId="pr-code:github">{github.BODY_COPY.too_large}</OutLink>);
    case "unavailable": return say("pr-code:unavailable", <>{github.BODY_COPY.unavailable} <OutLink href={url} testId="pr-code:github">在 GitHub 查看</OutLink></>);
    case "empty": return say("pr-code:no-changes", body.renamed ? github.BODY_COPY.emptyRenamed : github.BODY_COPY.empty);
    case "binary": case "uncached": return say(`pr-code:${body.kind}`, github.BODY_COPY[body.kind]);
    case "patch": return (
      <div className="pr-code__lines" data-testid="pr-code:lines">
        <DiffView key={file.path} diff={diff!} layout={mode} />
        {diff!.truncated && say("pr-code:capped", <OutLink href={url}>{github.BODY_COPY.capped}，在 GitHub 查看</OutLink>)}
      </div>
    );
  }
}

/** 代码: the changed files with a filter, and the changes of one of them. */
export function CodeView({ ctx }: { ctx: PrPanelContext }) {
  const files = ctx.section("files");
  const diff = ctx.section("diff");
  const [picked, setPicked] = ctx.remember<string | null>("code:file", null);
  const [mode, setMode] = ctx.remember<github.CodeMode>("code:mode", "unified");
  const [listed, setListed] = ctx.remember("code:list", true);
  const [filter, setFilter] = ctx.remember("code:filter", "");
  const [root, width] = useWidth<HTMLDivElement>();
  const rows = github.fileRows(files.items, filter);
  const path = github.selectedPath(files.items, picked);
  const file = github.fileRows(files.items, "").find(row => row.path === path);
  const entry = diff.items.find(item => item.path === path);
  const { canRead, more, show } = ctx;

  // The changes come 25 files at a time, so the next pages are read until the picked file is among them.
  const next = path === null ? null : github.diffStep(diff, entry !== undefined, canRead);
  const rowsRead = diff.items.length;
  useEffect(() => {
    if (next) void (next === "show" ? show("diff") : more("diff"));
  }, [next, rowsRead, show, more]);
  // A filter looks at every file.
  const restOfFiles = Boolean(filter.trim()) && files.more && !files.loading && !files.error && canRead;
  useEffect(() => { if (restOfFiles) void more("files"); }, [restOfFiles, files.items.length, more]);

  const step = useRef((_: number) => {});
  step.current = delta => {
    const to = github.stepFile(rows, path, delta);
    if (to === null) return;
    setPicked(to);
    root.current?.querySelector(`[data-file="${CSS.escape(to)}"]`)?.scrollIntoView({ block: "nearest" });
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || composes(event)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const inside = target !== null && root.current?.closest(".pr-panel")?.contains(target);
      if (!inside || target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.closest("[role=radiogroup], [role=tablist], [role=menu]")) return;
      const delta = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key];
      if (!delta) return;
      event.preventDefault();
      step.current(delta);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [root]);

  if (files.loaded && files.items.length === 0) {
    return <div className="pr-state" data-testid="pr-code:empty"><span className="pr-state__icon"><Icon name="diff" size={20} /></span><strong>没有文件变更</strong></div>;
  }
  const body = github.codeBody({ entry, file, diff, canRead, refreshing: ctx.refreshing });
  const title = file && (file.previousPath ? `${file.previousPath} → ` : "") + (listed ? file.path : file.name);
  return (
    <div ref={root} className="pr-code" data-testid="pr-code">
      {listed && (
        <div className="pr-code__files" data-testid="pr-code:files" style={{ width: width > 0 && width < 600 ? Math.max(120, Math.min(200, Math.round(width * 0.38))) : 280 }}>
          <label className="pr-code__filter">
            <Icon name="filter" size={13} />
            <input type="text" value={filter} placeholder="筛选文件" aria-label="筛选文件" autoComplete="off" spellCheck={false} data-testid="pr-code:filter" onChange={event => setFilter(event.target.value)} />
          </label>
          <div className="pr-code__list">
            {rows.map(row => (
              <button key={row.path} type="button" className="pr-code__file" data-file={row.path} data-testid={`pr-code:file:${row.path}`} aria-label={row.label} aria-pressed={row.path === path} title={row.path} onClick={() => setPicked(row.path)}>
                <span className="pr-code__name"><span className="truncate pr-code__dir">{row.dir}</span><span className="truncate">{row.name}</span></span>
                <Counts row={row} />
              </button>
            ))}
            {filter && files.loaded && rows.length === 0 && <p className="pr-note" data-testid="pr-code:no-match">没有匹配的文件</p>}
            <SectionState ctx={ctx} section="files" testId="pr-code:files-state" />
            <MoreRows ctx={ctx} section="files" testId="pr-code:files" truncated={(
              <p className="pr-note"><OutLink href={github.filesUrl(ctx.target)}>文件太多，只显示了前 {files.items.length} 个，在 GitHub 查看</OutLink></p>
            )} />
          </div>
        </div>
      )}
      <div className="pr-code__diff" data-testid="pr-code:diff">
        {!file ? <Loading testId="pr-code:diff-loading" widths={WIDTHS} /> : (
          <>
            <div className="pr-code__head">
              {!listed && <button type="button" className="bosun-chrome-icon-btn" aria-label="文件列表" title="文件列表" data-testid="pr-code:list-toggle" onClick={() => setListed(true)}><Icon name="panel-left" size={15} /></button>}
              <span className="mono pr-code__path" data-testid="pr-code:path">{title}</span>
              <Counts row={file} />
              <span className="pr-line__end pr-line">
                <SegmentedControl items={MODES} value={mode} label="差异的排列方式" role="radiogroup" size="sm" onChange={value => { setMode(value); setListed(github.listAfterMode(value, width)); }} />
                <CopyButton inline text={file.path} name={`复制 ${file.path}`} testId="pr-code:copy-path" />
              </span>
            </div>
            <DiffBody ctx={ctx} body={body} file={file} mode={mode} />
          </>
        )}
      </div>
    </div>
  );
}

export const Counts = ({ row }: { row: { additions: number; deletions: number } }) => (
  <span className="mono pr-counts"><span>+{row.additions}</span><span>−{row.deletions}</span></span>
);
