import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatBytes, type BosunDataSource, type ThreadId } from "@bosun/client-core";
import { composes } from "./composing.ts";
import { useEditors } from "../editors/editors.ts";
import { changedFiles, findFiles, isScratch, visibleRows, type FileMark } from "../files/paths.ts";
import { saveBlob } from "../files/save.ts";
import { isMarkdown, previewKind, useFilePreview } from "../files/useFilePreview.ts";
import { countLines, highlightCode, languageOfPath, runsByLine, type CodeRun } from "../markdown/code-highlight.ts";
import { copyText, useFlash } from "../markdown/CodeBlock.tsx";
import { MessageLinksContext, type MessageLinks } from "../markdown/context.ts";
import { isApple, isShortcut, shortcutHint } from "../state/shortcuts.ts";
import { forgetPicture, keptPicture, usePicture } from "../state/pictures.ts";
import { Icon } from "./Icon.tsx";
import { ActionButton, Button, Spinner, Waiting } from "./kit.tsx";
import { Lightbox } from "./Lightbox.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import type { PanelViewProps } from "./panel-views.tsx";
import { useProjectFiles } from "./useProjectFiles.ts";
import "../styles/files.css";

const MARK_LABEL: Record<FileMark, string> = { M: "已修改", A: "新建" };
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** A file that the person asked for. It is a new object each time, so asking again reads the file again. */
interface Asked { path: string; line?: number }

/** The lines are drawn in groups, so that the browser can leave out the ones that are far away. */
const GROUP = 200;
const LINE_HEIGHT = 22;

const CodeLines = React.memo(function CodeLines({ lines, first, marked, digits }: {
  lines: readonly CodeRun[][]; first: number; marked: number | undefined; digits: number;
}) {
  return (
    <div className="file-code__group" style={{ containIntrinsicSize: `auto ${lines.length * LINE_HEIGHT}px` }}>
      {lines.map((runs, index) => {
        const number = first + index;
        return (
          <div key={number} className="file-line" {...(marked === number ? { "data-marked": true, "data-testid": `file-line-highlight:${number}` } : {})}>
            <span className="file-line__number" style={{ width: digits * 8 }}>{number}</span>
            <code>{runs.map((run, at) => run.kind ? <span key={at} className={`syntax-${run.kind}`}>{run.text}</span> : run.text)}</code>
          </div>
        );
      })}
    </div>
  );
});

const NO_LINE = {};

export function CodeView({ path, text, asked = NO_LINE }: { path: string; text: string; asked?: Pick<Asked, "line"> }) {
  const box = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const lines = runsByLine(highlightCode(text.replaceAll("\r\n", "\n").replace(/\n$/, ""), languageOfPath(path)));
    return Array.from({ length: Math.ceil(lines.length / GROUP) }, (_, index) => lines.slice(index * GROUP, (index + 1) * GROUP));
  }, [path, text]);
  const digits = Math.max(3, String(countLines(text)).length);
  useLayoutEffect(() => {
    if (asked.line) box.current?.querySelector("[data-marked]")?.scrollIntoView?.({ block: "center" });
  }, [asked, groups]);
  return (
    <div ref={box} className="file-code">
      {groups.map((lines, index) => {
        const first = index * GROUP + 1;
        const { line } = asked;
        return <CodeLines key={first} lines={lines} first={first} digits={digits} marked={line && line >= first && line < first + GROUP ? line : undefined} />;
      })}
    </div>
  );
}

interface PreviewProps {
  source: BosunDataSource;
  threadId: ThreadId;
  asked: Asked;
  machineName: string;
  reachable: boolean;
  /** Opens it in an editor of this computer. */
  onEdit: (() => Promise<void>) | undefined;
  onClose: () => void;
}

/** The head over a file. Its download is the whole file, also when only the start of it is shown. */
function Head({ path, badge, text, save, onEdit, onClose }: {
  path: string; badge?: string; text?: string | undefined; save?: () => Promise<boolean>; onEdit: PreviewProps["onEdit"]; onClose: () => void;
}) {
  const [said, say] = useFlash<string>();
  return (
    <div className="file-preview__head">
      <span className="mono file-preview__title" data-testid="file-preview-title" title={path}>
        {path.includes("/") && <span>{folderOf(path)}/</span>}
        <span>{nameOf(path)}</span>
      </span>
      {badge && <span className="file-preview__badge" data-testid="file-preview-badge">{badge}</span>}
      <span className="file-preview__said" role="status">{said}</span>
      {onEdit && (
        <ActionButton className="bosun-chrome-icon-btn" data-testid="file-open-editor" aria-label="在编辑器中打开" title="在编辑器中打开" onClick={onEdit}>
          <Icon name="edit" size={14} />
        </ActionButton>
      )}
      {text !== undefined && (
        <ActionButton
          className="bosun-chrome-icon-btn"
          data-testid="file-preview-copy"
          aria-label="复制全文"
          title="复制全文"
          onClick={() => copyText(text).then(() => say("已复制"), () => say("复制失败"))}
        >
          <Icon name="copy" size={14} />
        </ActionButton>
      )}
      {save && (
        <ActionButton
          className="bosun-chrome-icon-btn"
          data-testid="file-preview-download"
          aria-label="保存"
          title="保存"
          onClick={() => save().then(here => { if (here) say("已保存"); }, () => say("保存失败"))}
        >
          <Icon name="download" size={14} />
        </ActionButton>
      )}
      <button type="button" className="bosun-chrome-icon-btn" aria-label="关闭预览" title="关闭预览" onClick={onClose}><Icon name="x" size={13} /></button>
    </div>
  );
}

function Loading() {
  return <div className="file-preview__state" data-testid="file-preview-loading" role="status"><Spinner size={18} /><small>读取中…</small></div>;
}

function Failed({ message, retry, again }: { message: string; retry: boolean; again: () => void }) {
  return (
    <div className="file-preview__state" data-testid="file-preview-error" role="alert">
      <Icon name="alert" size={18} />
      <span>{message}</span>
      {retry && <Button compact label="重试" testId="file-preview-retry" onClick={again} />}
    </div>
  );
}

/**
 * A file of the project can be replaced under the same path, so each time the person asks for it is a read of its own.
 * Pictures that messages hold do not change, and keep their one read.
 */
const askedReads = new WeakMap<Asked, number>();
let lastAsk = 0;
function readOf(asked: Asked): number {
  let read = askedReads.get(asked);
  if (read === undefined) askedReads.set(asked, read = ++lastAsk);
  return read;
}

/**
 * The newest read of each project picture that was shown, so that it can stand in while the computer is out of reach.
 * Only a few are remembered, and one is forgotten as soon as its picture is let go: trimmed, replaced, or all at sign-out.
 */
const LATEST = 16;
const latest = new Map<string, string>();
function latestOf(base: string): string | undefined {
  for (const [path, key] of latest) if (!keptPicture(key)) latest.delete(path);
  return latest.get(base);
}
function showLatest(base: string, key: string): void {
  const before = latestOf(base);
  latest.delete(base);
  latest.set(base, key);
  if (before && before !== key) forgetPicture(before);
  for (const [path, old] of latest) {
    if (latest.size <= LATEST) break;
    latest.delete(path);
    forgetPicture(old);
  }
}

function ImagePreview({ source, threadId, asked, reachable, onEdit, onClose }: PreviewProps) {
  const { path } = asked;
  const box = useRef<HTMLDivElement>(null);
  const base = `${threadId}\nproject\n${path}`;
  const key = `${base}\nread ${readOf(asked)}`;
  /** The read whose picture is open large. A newer read closes it. */
  const [open, setOpen] = useState<string>();
  const state = usePicture(box, key, path, () => source.readProjectImage!(threadId, path), String(reachable));
  const fresh = state.phase === "ready" ? state.picture : undefined;

  // Once this read is shown, it is the version of the path, and the one before goes.
  useEffect(() => { if (fresh) showLatest(base, key); }, [fresh, base, key]);
  // A read that was left before it was shown goes too, also when it answers late. Remounting in place keeps it.
  const here = useRef<string | undefined>(undefined);
  useEffect(() => {
    here.current = key;
    return () => {
      here.current = undefined;
      setTimeout(() => { if (here.current !== key && latest.get(base) !== key) forgetPicture(key); }, 0);
    };
  }, [base, key]);

  // Out of reach, the last version that was read is better than nothing, and it says what it is.
  const shown = latestOf(base);
  const stale = !fresh && !reachable && shown && shown !== key ? keptPicture(shown) : undefined;
  const picture = fresh ?? stale;
  return (
    <>
      <Head path={path} onEdit={onEdit} onClose={onClose} {...(picture ? { badge: `${picture.width}×${picture.height}${stale ? " · 此前读取" : ""}`, save: () => saveBlob(source, nameOf(path), picture.blob) } : {})} />
      <div ref={box} className="file-preview__body">
        {stale && <p className="file-preview__note" data-testid="file-preview-stale" role="status">现在读不到这台电脑，下面是此前读到的版本，可能不是最新</p>}
        {!stale && state.phase === "loading" && <Loading />}
        {!stale && state.phase === "error" && <Failed message={state.message} retry={state.retry} again={state.again} />}
        {picture && (
          <button type="button" className="file-preview__image" aria-label={`查看大图 ${path}`} data-testid="file-preview-open-lightbox" onClick={() => setOpen(key)}>
            <img src={picture.url} alt={nameOf(path)} draggable={false} />
          </button>
        )}
      </div>
      {picture && open === key && <Lightbox shown={[{ id: path, name: nameOf(path), picture }]} at={0} source={source} onClose={() => setOpen(undefined)} />}
    </>
  );
}

function PdfView({ blob, name }: { blob: Blob; name: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return url ? <iframe className="file-preview__pdf" title={name} src={url} /> : null;
}

function TextPreview({ source, threadId, asked, machineName, reachable, onEdit, onClose }: PreviewProps) {
  const { path } = asked;
  const state = useFilePreview({ source, threadId, path, asked, machineName, reachable });
  const content = state.phase === "ready" ? state.content : undefined;
  const whole = async () => {
    if (content?.blob) return content.blob;
    if (content?.text !== undefined && !content.truncated) return new Blob([content.text], { type: "text/plain" });
    return new Blob([await source.readProjectImage!(threadId, path) as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" });
  };
  const canSave = content && (content.blob || (content.text !== undefined && !content.truncated) || (source.readProjectImage && reachable));
  const save = canSave ? async () => saveBlob(source, nameOf(path), await whole()) : undefined;
  const [said, say] = useFlash<string>();
  const binary = content && !content.blob && content.text === undefined;
  return (
    <>
      <Head path={path} text={content?.truncated ? undefined : content?.text} onEdit={onEdit} onClose={onClose} {...(state.phase === "ready" ? { badge: state.badge } : {})} {...(save && !binary ? { save } : {})} />
      <div className="file-preview__body" data-testid="file-preview">
        {state.phase === "loading" && <Loading />}
        {state.phase === "error" && <Failed {...state} />}
        {content?.blob && <PdfView blob={content.blob} name={nameOf(path)} />}
        {binary && (
          <div className="file-preview__binary" data-testid="file-preview-binary">
            <strong>{nameOf(path)}</strong>
            <span>此文件类型不支持内嵌预览</span>
            {save && (
              <Button
                compact
                label={said ?? "保存到本机"}
                testId="file-preview-save"
                onClick={() => save().then(here => { if (here) say("已保存"); }, () => say("保存失败"))}
              />
            )}
          </div>
        )}
        {content?.text !== undefined && (
          <>
            {content.truncated && <p className="file-preview__note">文件较大，这里只显示开头 {formatBytes(new Blob([content.text]).size)}</p>}
            {/\.(?:svg|html?)$/i.test(path) && <p className="file-preview__note">这里显示源码，不会作为网页运行</p>}
            {isMarkdown(path) && !asked.line
              ? <div className="file-preview__markdown"><MarkdownBody markdown={content.text} /></div>
              : <CodeView path={path} text={content.text} asked={asked} />}
          </>
        )}
      </div>
    </>
  );
}

/** 文件 in the right panel: the tree of the thread's project beside the file that was chosen or that a link asked for. */
export function FilePanel({ source, snapshot, tab }: PanelViewProps<"files">) {
  const { id: threadId, location } = snapshot.summary;
  const machine = source?.machines().find(entry => entry.id === location.machineId);
  const connection = source?.connection() ?? "offline";
  const machineOnline = machine?.online ?? true;
  const reachable = machineOnline && connection === "connected";
  // The links of the conversation lead to single files here, and nothing lists the others.
  const linksOnly = isScratch(snapshot.summary);
  const files = useProjectFiles(source?.listFiles && !linksOnly ? {
    scope: `${location.machineId}:${location.projectId}:${threadId}`,
    machineName: location.machineName,
    machineOnline,
    connection,
    verb: "查看",
    list: path => source.listFiles!(threadId, path),
  } : undefined, true, null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [asked, setAsked] = useState<Asked>();
  const [query, setQuery] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const editors = useEditors(source);
  const [editError, setEditError] = useState<string>();
  useEffect(() => setEditError(undefined), [asked]);
  const marks = changedFiles(snapshot);

  useEffect(() => {
    if (tab.path) setAsked({ path: tab.path, ...(tab.line ? { line: tab.line } : {}) });
  }, [tab]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (linksOnly || event.defaultPrevented || !isShortcut(event, "file-search") || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setQuery(now => now ?? "");
      search.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [linksOnly]);

  const links = useMemo((): MessageLinks => source && asked ? {
    pictures: {
      source, threadId, projectRoot: location.path, folder: folderOf(asked.path),
      scratch: false, machine: location.machineName,
    },
    openFile: (path, line) => setAsked({ path, ...(line ? { line } : {}) }),
  } : {}, [source, threadId, asked, location.path, location.machineName]);

  if (!source) return null;
  const toggle = (path: string, cut: boolean) => {
    if (cut && !open.has(path) && !files.subtrees.has(path)) files.retryDirectory(path);
    setOpen(now => {
      const next = new Set(now);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };
  const searching = query?.trim() ? findFiles(files.tree, query, files.subtrees) : undefined;
  const edit = editors && machine && ((file: Asked) => {
    setEditError(undefined);
    return editors.open({ machine, root: location.path, file }).catch((err: Error) => setEditError(err.message));
  });
  /** With ⌘ or Ctrl, a file opens in the editor instead. */
  const pick = (event: React.MouseEvent, path: string) => {
    if (edit && (isApple() ? event.metaKey : event.ctrlKey)) void edit({ path });
    else setAsked({ path });
  };
  const preview = asked && { source, threadId, asked, machineName: location.machineName, reachable, onEdit: edit && (() => edit(asked)), onClose: () => setAsked(undefined) };

  return (
    <div className="files-panel" data-testid="files-panel" data-preview={asked ? true : undefined}>
      {editError && <p className="files-panel__failure" role="alert">{editError}</p>}
      {linksOnly && !preview && <p className="files-panel__status">点对话里的文件链接，在这里查看。</p>}
      {!linksOnly && <div className="files-panel__tree">
        {query !== undefined && (
          <div className="files-panel__search">
            <input
              ref={search}
              autoFocus
              data-testid="file-search"
              aria-label="按文件名搜索"
              placeholder="按文件名搜索"
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (composes(event)) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery(undefined);
                } else if (event.key === "Enter" && searching?.paths[0]) setAsked({ path: searching.paths[0] });
              }}
            />
            <button type="button" className="bosun-chrome-icon-btn" data-testid="file-search-close" aria-label="关闭搜索" title="关闭搜索" onClick={() => setQuery(undefined)}>
              <Icon name="x" size={13} />
            </button>
          </div>
        )}
        <div className="files-panel__rows">
          {(files.status === "loading" || files.status === "idle") && <p className="files-panel__status" role="status"><Waiting>正在读取文件…</Waiting></p>}
          {files.status === "error" && (
            <div className="files-panel__status" role="alert">
              <p>{files.error?.message ?? "文件列表加载失败"}</p>
              {files.error?.retryable && <Button compact label="重试文件列表" onClick={files.retry} />}
            </div>
          )}
          {files.status === "loaded" && !searching && files.tree.length === 0 && <p className="files-panel__status">没有文件</p>}
          {files.status === "loaded" && !searching && visibleRows(files.tree, open, files.subtrees).map(({ node, depth }) => {
            const folder = node.kind === "directory";
            const mark = folder ? undefined : marks.get(node.path);
            const cut = folder && node.truncated === true;
            const reading = cut && open.has(node.path) && !files.subtrees.has(node.path) && files.subtree?.dir === node.path ? files.subtree : undefined;
            const indent = { paddingLeft: 10 + Math.min(depth, 6) * 14 };
            return (
              <React.Fragment key={node.path}>
                <button
                  type="button"
                  className="files-panel__row"
                  data-testid={`file-node:${node.path}`}
                  data-selected={asked?.path === node.path || undefined}
                  title={node.path}
                  style={indent}
                  {...(folder ? { "aria-expanded": open.has(node.path) } : {})}
                  onClick={event => folder ? toggle(node.path, cut) : pick(event, node.path)}
                >
                  <Icon name={folder ? "folder" : "file"} size={14} />
                  <span className="truncate">{node.name}</span>
                  {mark && <span className="mono files-panel__mark" data-mark={mark} data-testid={`file-status:${mark}:${node.path}`} role="img" aria-label={MARK_LABEL[mark]} title={MARK_LABEL[mark]}>{mark}</span>}
                </button>
                {reading && (
                  <div className="files-panel__status" style={{ paddingLeft: indent.paddingLeft + 14 }} role={reading.error ? "alert" : "status"}>
                    <p>{reading.error?.message ?? <Waiting>正在读取…</Waiting>}</p>
                    {reading.error?.retryable && <Button compact label="重试" onClick={() => files.retryDirectory(node.path)} />}
                  </div>
                )}
              </React.Fragment>
            );
          })}
          {searching?.paths.map(path => (
            <button
              key={path}
              type="button"
              className="mono files-panel__match"
              data-testid={`file-match:${path}`}
              data-selected={asked?.path === path || undefined}
              title={path}
              onClick={event => pick(event, path)}
            >
              {path}
            </button>
          ))}
          {searching?.paths.length === 0 && <p className="files-panel__status">没有匹配的文件</p>}
          {searching?.partial && <p className="files-panel__status">有的文件夹太大，没有列全。在文件列表里打开它，再搜索。</p>}
        </div>
        {query === undefined && files.status === "loaded" && files.tree.length > 0 && (
          <button type="button" className="files-panel__find" onClick={() => setQuery("")}>
            <Icon name="search" size={13} />
            <span className="truncate">按文件名搜索</span>
            <kbd aria-hidden="true">{shortcutHint("file-search")}</kbd>
          </button>
        )}
      </div>}
      {preview && (
        <div className="file-preview">
          <MessageLinksContext.Provider value={links}>
            {previewKind(preview.asked.path) === "image" && source.readProjectImage
              ? <ImagePreview key={preview.asked.path} {...preview} />
              : <TextPreview key={preview.asked.path} {...preview} />}
          </MessageLinksContext.Provider>
        </div>
      )}
    </div>
  );
}
