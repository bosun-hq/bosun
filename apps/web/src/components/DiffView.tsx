import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { diffNoteLines, locateDiffNote, type DiffNote, type ThreadId, type UnifiedFileDiff } from "@bosun/client-core";
import { composes } from "./composing.ts";
import { diffRuns, splitRows, type DiffRun, type SplitRow } from "../diff/lines.ts";
import { removeDiffNote, saveDiffNote, useDiffNotes } from "../state/diff-notes.ts";
import { Icon } from "./Icon.tsx";

interface Range {
  from: number;
  to: number;
}

const lineLabel = (note: Pick<DiffNote, "lines">) => {
  const at = diffNoteLines(note);
  return at ? `${at.old ? "旧文件" : ""}第 ${at.range} 行` : `${note.lines.length} 行`;
};

export type DiffLayout = "unified" | "split";

const LineText = React.memo(function LineText({ runs }: { runs: readonly DiffRun[] }) {
  return (
    <span className="diff-code">
      {runs.map(({ text, kind, changed }, at) =>
        kind || changed ? <span key={at} {...(kind ? { className: `syntax-${kind}` } : {})} {...(changed ? { "data-changed": true } : {})}>{text}</span> : text)}
    </span>
  );
});

/** With `notesFor`, a person can write notes on the lines for that thread. */
export function DiffView({ diff, notesFor, bare = false, layout = "unified", headless = false, onOpenFile }: {
  diff: UnifiedFileDiff;
  notesFor?: ThreadId;
  /** Only the lines, with their sign and without numbers, in a box that scrolls: for a card with a head of its own. */
  bare?: boolean;
  /** The card already names the file and counts its lines. */
  headless?: boolean;
  /** "split" has the old file on the left and the new one on the right. */
  layout?: DiffLayout;
  /** Shows the file itself, at the first line that changed. */
  onOpenFile?: (line?: number) => void;
}) {
  const saved = useDiffNotes(notesFor);
  // `anchor` is the line the selection started from.
  const [open, setOpen] = useState<{ note: DiffNote; anchor: number } | null>(null);
  const [drag, setDrag] = useState<Range | null>(null);
  const dragRef = useRef<Range | null>(null);

  // The text lives in the store. A note that was removed or sent there is no longer open here.
  const kept = open && saved.find(n => n.id === open.note.id);
  const editing = open && (kept ?? (open.note.text.trim() ? null : open.note));

  const edit = (note: DiffNote, anchor: number) => {
    setOpen({ note, anchor });
    if (notesFor) saveDiffNote(notesFor, note);
  };

  /** Up to the end of the part of the file the first line is in. */
  const spanOf = (anchor: number, end: number): Range => {
    const step = end < anchor ? -1 : 1;
    let to = anchor;
    while (to !== end && diff.lines[to + step]?.type !== "hunk") to += step;
    return { from: Math.min(anchor, to), to: Math.max(anchor, to) };
  };

  const pick = (anchor: number, end: number, extend: boolean) => {
    const { from, to } = spanOf(anchor, end);
    const base = extend && editing ? editing : { id: `note_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, text: "" };
    edit({ ...base, path: diff.path, at: from, lines: diff.lines.slice(from, to + 1) }, anchor);
  };

  const pickLine = (index: number, shift: boolean) => {
    const span = open && editing && (shift || !editing.text.trim()) ? spanOf(open.anchor, index) : null;
    const extend = span !== null && index >= span.from && index <= span.to;
    pick(extend ? open!.anchor : index, index, extend);
  };

  const startDrag = (index: number) => {
    dragRef.current = { from: index, to: index };
    const stop = () => {
      window.removeEventListener("mouseup", stop);
      const range = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (range && range.from !== range.to) pickRef.current(range.from, range.to, false);
    };
    window.addEventListener("mouseup", stop);
  };
  const pickRef = useRef(pick);
  useEffect(() => {
    pickRef.current = pick;
  });

  const moveFocus = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-note-line]")];
    const next = rows[rows.indexOf(e.target as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)];
    if (!rows.includes(e.target as HTMLElement) || !next) return;
    e.preventDefault();
    next.focus();
  };

  const notes = editing && !kept ? [...saved, editing] : saved;
  const placed = notesFor ? notes.map(note => ({ note, at: locateDiffNote(diff, note) })).filter(({ at }) => at >= 0) : [];
  const dragged = drag && spanOf(drag.from, drag.to);
  const firstLine = diff.lines.findIndex(line => line.type !== "hunk");
  const runs = diffRuns(diff);
  const split = layout === "split" && !bare;
  const rows = split ? splitRows(diff.lines) : diff.lines.map((_, index) => ({ new: index }));

  /** `side`: the half of the split layout. A line that did not change is in both, and the keyboard reaches the one on the right. */
  const lineAt = (idx: number, side?: "old" | "new") => {
    const line = diff.lines[idx]!;
    const mark = line.type === "add" ? " diff-line--add" : line.type === "del" ? " diff-line--del" : "";
    const content = (
      <>
        {bare && <span className="diff-gutter diff-gutter--sign">{line.type === "add" ? "+" : line.type === "del" ? "−" : " "}</span>}
        {!bare && side !== "new" && <span className="diff-gutter">{line.oldLine ?? ""}</span>}
        {!bare && side !== "old" && <span className="diff-gutter">{line.newLine ?? ""}</span>}
        <LineText runs={runs[idx]!} />
      </>
    );
    if (!notesFor) return <div className={`diff-line${mark}`}>{content}</div>;
    const picked = dragged
      ? idx >= dragged.from && idx <= dragged.to
      : placed.some(({ note, at }) => note.id === editing?.id && idx >= at && idx < at + note.lines.length);
    const copy = side === "old" && line.type === "context";
    return (
      <div
        className={`diff-line${mark} diff-line--note${picked ? " diff-line--picked" : ""}`}
        {...(copy ? { "aria-hidden": true } : {
          role: "button",
          tabIndex: idx === firstLine ? 0 : -1,
          "data-note-line": idx,
          "aria-expanded": picked,
          "aria-label": `批注${lineLabel({ lines: [line] })}：${line.text}`,
        })}
        onMouseDown={e => {
          if (e.button !== 0 || !(e.target as Element).closest(".diff-gutter")) return;
          e.preventDefault();
          startDrag(idx);
        }}
        onMouseEnter={() => {
          if (!dragRef.current) return;
          dragRef.current = { ...dragRef.current, to: idx };
          setDrag(dragRef.current);
        }}
        onClick={e => {
          // Code that is being selected to copy is no click.
          if ((e.target as Element).closest(".diff-code") && !e.shiftKey && window.getSelection()?.toString()) return;
          pickLine(idx, e.shiftKey);
        }}
        onKeyDown={e => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          pickLine(idx, e.shiftKey);
        }}
      >
        {content}
      </div>
    );
  };

  const notesUnder = (ends: readonly (number | undefined)[]) => placed
    .filter(({ note, at }) => ends.includes(at + note.lines.length - 1))
    .map(({ note, at }) =>
      note.id === editing?.id ? (
        <NoteEditor key={note.id} note={note} onChange={text => edit({ ...note, text }, open!.anchor)} onClose={() => setOpen(null)} />
      ) : (
        <div key={note.id} className="diff-note" data-testid="diff-note">
          <button type="button" className="diff-note__text" title="修改批注" onClick={() => setOpen({ note, anchor: at })}>
            {note.text}
          </button>
          <button type="button" className="bosun-queued-icon-btn" aria-label="移除批注" onClick={() => removeDiffNote(notesFor!, note.id)}>
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>
      ));

  return (
    <div className="diff-box" data-bare={bare || undefined} data-layout={split ? "split" : undefined} data-testid={`diff:${diff.path}`}>
      {!bare && !headless && <div className="diff-box__head">
        <span className="mono truncate diff-box__path" title={diff.path}>{diff.path}</span>
        <span className="tabular diff-box__counts">
          <span style={{ color: "var(--diff-add-fg)" }}>+{diff.added}</span>
          <span style={{ color: "var(--diff-del-fg)" }}>−{diff.removed}</span>
          {onOpenFile && (
            <button type="button" className="diff-box__open" aria-label={`查看文件 ${diff.path}`} title="查看文件" onClick={() => onOpenFile(firstChangedLine(diff))}>
              <Icon name="file" size={14} />
            </button>
          )}
        </span>
      </div>}
      <div className="diff-scroll" {...(bare ? { tabIndex: 0, role: "group", "aria-label": `${diff.path} 的差异` } : {})} {...(notesFor ? { onKeyDown: moveFocus } : {})}>
        {rows.map((row: SplitRow, at) => {
          const idx = row.new ?? row.old!;
          const line = diff.lines[idx]!;
          if (line.type === "hunk") {
            // Its numbers mean nothing without the numbers of the lines.
            return bare && idx < firstLine ? null : <div key={at} className="diff-line diff-line--hunk">{line.text}</div>;
          }
          return (
            <React.Fragment key={at}>
              {split ? (
                <div className="diff-row">
                  {row.old === undefined ? <span className="diff-empty" /> : lineAt(row.old, "old")}
                  {row.new === undefined ? <span className="diff-empty" /> : lineAt(row.new, "new")}
                </div>
              ) : lineAt(idx)}
              {notesUnder([row.old, row.new])}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
}

/** Where to look in the new file. */
export const firstChangedLine = ({ lines }: UnifiedFileDiff): number | undefined => {
  const at = lines.findIndex(line => line.type === "add" || line.type === "del");
  return lines.slice(Math.max(0, at)).find(line => line.newLine !== undefined)?.newLine;
};

function NoteEditor({ note, onChange, onClose }: { note: DiffNote; onChange: (text: string) => void; onClose: () => void }) {
  return (
    <div className="diff-note diff-note--open">
      <NoteTextarea text={note.text} testId="diff-note-input" onChange={onChange} onDone={onClose} />
      <div className="diff-note__foot">
        <span className="truncate">
          {lineLabel(note)}
          {!note.text.trim() && " · 点另一行可以选一段"}
        </span>
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
          {note.text.trim() ? "完成" : "取消"}
        </button>
      </div>
    </div>
  );
}

/** What is typed is saved at once, so there is nothing to confirm. */
export function NoteTextarea({
  text,
  testId,
  onChange,
  onDone,
}: {
  text: string;
  testId: string;
  onChange: (text: string) => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // The first letter adds a row above the composer, which takes room from the page.
  const empty = !text.trim();
  useEffect(() => {
    void ref.current?.parentElement?.scrollIntoView?.({ block: "nearest" });
  }, [empty]);
  return (
    <textarea
      ref={ref}
      className="diff-note__input"
      data-testid={testId}
      aria-label="批注"
      placeholder="写批注"
      rows={2}
      value={text}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => {
        if (composes(e)) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          e.stopPropagation();
          onDone();
        }
      }}
    />
  );
}
