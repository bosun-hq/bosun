import { useContext, useState } from "react";
import type { ThreadId, UnifiedFileDiff } from "@bosun/client-core";

import { pathInProject } from "../files/paths.ts";
import { copyText, useFlash } from "../markdown/CodeBlock.tsx";
import { MessageLinksContext } from "../markdown/context.ts";
import type { ChangedFile, FileChange, WorkRow } from "../timeline/work.ts";
import { DiffView, firstChangedLine } from "./DiffView.tsx";
import { Icon } from "./Icon.tsx";
import { StateMark } from "./ToolCalls.tsx";

/** The first files of the summary at the end of a turn. The rest are behind 显示更多. */
const ROLLUP_FILES = 20;

const verbs = { add: "新建", update: "修改", delete: "删除" } as const;
const icons = { add: "plus", update: "edit", delete: "file" } as const;
const notes = { interrupted: "已中断", failed: "失败", declined: "已拒绝", running: "未完成" } as const;

/** An edit that was refused or failed changed nothing. */
const changedNothing = ({ status }: FileChange) => status === "failed" || status === "declined" || status === "interrupted";

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function patchText(diff: UnifiedFileDiff): string {
  const lines = diff.lines.map(line => (line.type === "add" ? "+" : line.type === "del" ? "-" : line.type === "hunk" ? "" : " ") + line.text);
  return [
    `--- ${diff.kind === "add" ? "/dev/null" : `a/${diff.path}`}`,
    `+++ ${diff.kind === "delete" ? "/dev/null" : `b/${diff.path}`}`,
    ...lines,
    "",
  ].join("\n");
}

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <>
      <span className="work-counts work-counts--added">+{added}</span>
      <span className="work-counts work-counts--removed">−{removed}</span>
    </>
  );
}

const Fold = ({ open }: { open: boolean }) => (
  <span className="work-fold"><Icon name={open ? "chevron-down" : "chevron-right"} size={14} /></span>
);

function FileCard({ change, turn, nested, notesFor }: { change: FileChange; turn: boolean; nested: boolean; notesFor?: ThreadId }) {
  const [open, setOpen] = useState(false);
  const [copied, flash] = useFlash<"ok" | "failed">();
  const running = change.status === "running" && turn;
  const note = change.status === "ok" || running ? "" : notes[change.status];
  const { diff } = change;
  const undone = changedNothing(change);
  const { openFile, openDiff, pictures } = useContext(MessageLinksContext);
  const place = change.kind === "delete" ? undefined : pathInProject(diff.movedTo ?? change.path, pictures?.projectRoot ?? "");
  const verb = diff.movedTo ? "重命名" : verbs[change.kind];
  const name = nameOf(change.path);
  return (
    <>
      <div className="work-file" data-nested={nested || undefined}>
        <button
          type="button"
          className="work-line"
          data-testid={`file-row:${change.id}`}
          aria-expanded={open}
          aria-label={[
            diff.movedTo ? `${verb} ${name} → ${nameOf(diff.movedTo)}` : `${verb} ${name}`, `路径 ${change.path}`, running ? "进行中" : note,
            undone ? "" : diff.truncated ? "diff 已截断" : `新增 ${diff.added} 行，删除 ${diff.removed} 行`,
          ].filter(Boolean).join("，")}
          title={change.path}
          onClick={() => setOpen(!open)}
        >
          {change.status === "running" || change.status === "failed" || change.status === "declined"
            ? <StateMark state={change.status !== "running" ? change.status : running ? "running" : "unknown"} />
            : <span className="work-file__icon" data-kind={change.kind}><Icon name={diff.movedTo ? "file" : icons[change.kind]} size={14} /></span>}
          <span className="work-line__text">
            <span className="work-verb">{verb} </span>
            {diff.movedTo ? <><s className="work-verb">{name}</s> → {nameOf(diff.movedTo)}</> : name}
            {note && <span className="work-verb"> · {note}</span>}
          </span>
          {undone ? null : diff.truncated ? <span className="work-line__note">diff 已截断</span> : <Counts added={diff.added} removed={diff.removed} />}
          <Fold open={open} />
        </button>
        {!diff.truncated && <button type="button" className="work-quiet" onClick={() => void copyText(patchText(diff)).then(() => flash("ok"), () => flash("failed"))}>
          {copied === "ok" ? "已复制" : copied === "failed" ? "复制失败" : "复制 diff"}
        </button>}
        {openDiff && !undone && (
          <button type="button" className="work-icon" data-testid={`file-open:${change.id}`} aria-label={`在差异面板中查看 ${name}`} title="在差异面板中查看" onClick={() => openDiff(change.path)}>
            <Icon name="diff" size={14} />
          </button>
        )}
        {openFile && place && (
          <button type="button" className="work-icon" data-testid={`file-view:${change.id}`} aria-label={`查看文件 ${name}`} title="查看文件" onClick={() => openFile(place, firstChangedLine(diff))}>
            <Icon name="file" size={14} />
          </button>
        )}
      </div>
      {open && <div className="work-diff"><DiffView diff={diff} bare {...(notesFor ? { notesFor } : {})} /></div>}
    </>
  );
}

export function FileChangesCard({ row, notesFor }: { row: Extract<WorkRow, { kind: "files" }>; notesFor?: ThreadId }) {
  const [open, setOpen] = useState(false);
  const { files, turn } = row;
  const grouped = files.length > 1;
  const total = (side: "added" | "removed") => files.reduce((sum, file) => sum + (changedNothing(file) ? 0 : file.diff[side]), 0);
  return (
    <div className="work-card" data-testid={`files:${row.id}`}>
      {grouped && (
        <button type="button" className="work-line" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="work-file__icon"><Icon name="file" size={14} /></span>
          <span className="work-line__text">修改了 {files.length} 个文件</span>
          {!files.some(file => file.diff.truncated) && <Counts added={total("added")} removed={total("removed")} />}
          <Fold open={open} />
        </button>
      )}
      {(!grouped || open) && files.map(file => (
        <FileCard key={file.id} change={file} turn={turn} nested={grouped} {...(notesFor ? { notesFor } : {})} />
      ))}
    </div>
  );
}

function RollupFile({ file, notesFor }: { file: ChangedFile; notesFor?: ThreadId }) {
  const [open, setOpen] = useState(false);
  const name = nameOf(file.path);
  const folder = file.path.slice(0, file.path.length - name.length);
  return (
    <>
      <button
        type="button"
        className="work-line"
        aria-expanded={open}
        aria-label={`${file.path}，新增 ${file.added} 行，删除 ${file.removed} 行${file.partial ? "，部分差异" : ""}`}
        title={file.path}
        onClick={() => setOpen(!open)}
      >
        <span className="work-file__icon"><Icon name="file" size={14} /></span>
        <span className="work-line__text">{name}{folder && <span className="work-folder">{folder}</span>}</span>
        {file.partial && <span className="work-line__note">部分差异</span>}
        {file.changes.some(change => !change.diff.truncated) && <Counts added={file.added} removed={file.removed} />}
        <Fold open={open} />
      </button>
      {open && file.changes.map(change => <FileCard key={change.id} change={change} turn={false} nested {...(notesFor ? { notesFor } : {})} />)}
    </>
  );
}

/** The end of a turn that changed several files. */
export function TurnFiles({ row, notesFor }: { row: Extract<WorkRow, { kind: "rollup" }>; notesFor?: ThreadId }) {
  const [all, setAll] = useState(false);
  const { files } = row;
  const shown = all ? files : files.slice(0, ROLLUP_FILES);
  const total = (side: "added" | "removed") => files.reduce((sum, file) => sum + file[side], 0);
  return (
    <div className="work-card" data-testid={row.id}>
      <div className="work-line">
        <span className="work-file__icon"><Icon name="diff" size={14} /></span>
        <span className="work-line__text">{files.length} 个文件已修改</span>
        {files.some(file => file.partial) && <span className="work-line__note">部分差异</span>}
        <Counts added={total("added")} removed={total("removed")} />
      </div>
      {shown.map(file => <RollupFile key={file.path} file={file} {...(notesFor ? { notesFor } : {})} />)}
      {shown.length < files.length && (
        <button type="button" className="work-quiet" onClick={() => setAll(true)}>显示更多（{files.length - shown.length}）</button>
      )}
    </div>
  );
}
