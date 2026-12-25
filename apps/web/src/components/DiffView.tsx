import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { diffNoteLines, locateDiffNote, type DiffNote, type ThreadId, type UnifiedFileDiff } from "@bosun/client-core";
import { removeDiffNote, saveDiffNote, useDiffNotes } from "../state/diff-notes.ts";

interface Range {
  from: number;
  to: number;
}

const lineLabel = (note: Pick<DiffNote, "lines">) => {
  const at = diffNoteLines(note);
  return at ? `${at.old ? "旧文件" : ""}第 ${at.range} 行` : `${note.lines.length} 行`;
};

/** With `notesFor`, a person can write notes on the lines for that thread. */
export function DiffView({ diff, notesFor, bare = false }: {
  diff: UnifiedFileDiff;
  notesFor?: ThreadId;
  /** Only the lines, with their sign and without numbers, in a box that scrolls: for a card with a head of its own. */
  bare?: boolean;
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

  return (
    <div className="diff-box" data-bare={bare || undefined} data-testid={`diff:${diff.path}`}>
      {!bare && <div className="diff-box__head">
        <span className="mono truncate" style={{ color: "var(--title)", fontWeight: 500 }}>
          {diff.path}
        </span>
        <span className="tabular" style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
          <span style={{ color: "var(--diff-add-fg)" }}>+{diff.added}</span>
          <span style={{ color: "var(--diff-del-fg)" }}>−{diff.removed}</span>
        </span>
      </div>}
      <div className="diff-scroll" {...(bare ? { tabIndex: 0, role: "group", "aria-label": `${diff.path} 的差异` } : {})} {...(notesFor ? { onKeyDown: moveFocus } : {})}>
        {diff.lines.map((line, idx) => {
          if (line.type === "hunk") {
            // Its numbers mean nothing without the numbers of the lines.
            if (bare && idx < firstLine) return null;
            return (
              <div key={idx} className="diff-line diff-line--hunk">
                {line.text}
              </div>
            );
          }
          const sign = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
          const lineClass =
            line.type === "add"
              ? "diff-line diff-line--add"
              : line.type === "del"
                ? "diff-line diff-line--del"
                : "diff-line";
          const picked = dragged
            ? idx >= dragged.from && idx <= dragged.to
            : placed.some(({ note, at }) => note.id === editing?.id && idx >= at && idx < at + note.lines.length);
          const row = (
            <>
              {bare
                ? <span className="diff-gutter diff-gutter--sign">{sign}</span>
                : (
                  <>
                    <span className="diff-gutter">{line.oldLine ?? ""}</span>
                    <span className="diff-gutter">{line.newLine ?? ""}</span>
                  </>
                )}
              <span className="diff-code">{line.text}</span>
            </>
          );
          if (!notesFor) {
            return (
              <div key={idx} className={lineClass}>
                {row}
              </div>
            );
          }
          return (
            <React.Fragment key={idx}>
              <div
                role="button"
                tabIndex={idx === firstLine ? 0 : -1}
                className={`${lineClass} diff-line--note${picked ? " diff-line--picked" : ""}`}
                data-note-line={idx}
                aria-expanded={picked}
                aria-label={`批注${lineLabel({ lines: [line] })}：${line.text}`}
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
                {row}
              </div>
              {placed
                .filter(({ note, at }) => at + note.lines.length - 1 === idx)
                .map(({ note, at }) =>
                  note.id === editing?.id ? (
                    <NoteEditor
                      key={note.id}
                      note={note}
                      onChange={text => edit({ ...note, text }, open!.anchor)}
                      onClose={() => setOpen(null)}
                    />
                  ) : (
                    <div key={note.id} className="diff-note" data-testid="diff-note">
                      <button type="button" className="diff-note__text" title="修改批注" onClick={() => setOpen({ note, anchor: at })}>
                        {note.text}
                      </button>
                      <button type="button" className="bosun-queued-icon-btn" aria-label="移除批注" onClick={() => removeDiffNote(notesFor, note.id)}>
                        <X size={13} strokeWidth={1.8} />
                      </button>
                    </div>
                  ),
                )}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
}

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
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          e.stopPropagation();
          onDone();
        }
      }}
    />
  );
}
