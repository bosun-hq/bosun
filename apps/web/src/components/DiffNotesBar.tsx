import React, { useState } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { diffNoteLines, type BosunDataSource, type ThreadId } from "@bosun/client-core";
import { removeDiffNote, saveDiffNote, sendWithDiffNotes, useDiffNotes } from "../state/diff-notes.ts";
import { usePreferences } from "../state/preferences.tsx";
import { NoteTextarea } from "./DiffView.tsx";

/** Sends text to a thread the way its composer does: a running one gets it as the person prefers. */
export function useSendText(source: BosunDataSource, threadId: ThreadId): (text: string) => Promise<void> {
  const { duringRun } = usePreferences();
  return text => {
    if (!source.thread(threadId)?.summary.running) return source.sendMessage(threadId, text);
    return duringRun === "queue" ? source.queueMessage(threadId, text) : source.steer(threadId, text);
  };
}

/** The notes that go with the next message, above the composer. */
export function DiffNotesBar({ source, threadId, desktop }: { source: BosunDataSource; threadId: ThreadId; desktop: boolean }) {
  const notes = useDiffNotes(threadId);
  const sendText = useSendText(source, threadId);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (notes.length === 0) return null;

  const send = () => {
    setError(null);
    sendWithDiffNotes(threadId, "", sendText).catch((err: unknown) =>
      setError(err instanceof Error && err.message ? err.message : "请稍后重试。"),
    );
  };

  const finishEditing = () => {
    if (editing && !editing.text.trim()) removeDiffNote(threadId, editing.id);
    setEditing(null);
  };

  return (
    <div className={desktop ? "bosun-approval-dock bosun-approval-dock--desktop" : "bosun-approval-dock"} data-testid="diff-notes">
      <div className="composer-inner bosun-notes">
        <div className="bosun-notes__row">
          <button type="button" className="bosun-notes__toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {open ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
            <span className="tabular">{notes.length} 条批注</span>
            <span className="bosun-notes__hint">随下一条消息发送</span>
          </button>
          <button type="button" className="btn btn--secondary btn--sm" data-testid="diff-notes-send" onClick={send}>
            现在发送
          </button>
        </div>
        {error && <div role="alert" style={{ color: "var(--danger)" }}>发送未完成：{error}</div>}
        {open && (
          <ul>
            {notes.map(note => {
              const range = diffNoteLines(note)?.range;
              const label = `${note.path.split("/").pop()}${range ? `:${range}` : ""}`;
              return (
                <li key={note.id} data-testid="diff-notes-item" {...(editing?.id === note.id ? { onBlur: finishEditing } : {})}>
                  <span className="mono truncate bosun-notes__at" title={note.path}>{label}</span>
                  {editing?.id === note.id ? (
                    <NoteTextarea
                      text={editing.text}
                      testId="diff-notes-input"
                      onChange={text => {
                        setEditing({ id: note.id, text });
                        if (text.trim()) saveDiffNote(threadId, { ...note, text });
                      }}
                      onDone={finishEditing}
                    />
                  ) : (
                    <button type="button" className="truncate bosun-notes__text" title="修改批注" onClick={() => setEditing({ id: note.id, text: note.text })}>
                      {note.text}
                    </button>
                  )}
                  <button type="button" className="bosun-queued-icon-btn" aria-label={`移除 ${label} 的批注`} onClick={() => removeDiffNote(threadId, note.id)}>
                    <X size={13} strokeWidth={1.8} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
