import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { diffNoteLines, type BosunDataSource, type ThreadId } from "@bosun/client-core";
import { removeDiffNote, saveDiffNote, sendWithDiffNotes, useDiffNotes } from "../state/diff-notes.ts";
import { usePreferences, type SubtaskReplyTarget } from "../state/preferences.tsx";
import { ChoiceSelect } from "./FormControls.tsx";
import { NoteTextarea } from "./DiffView.tsx";

/** Sends text to a thread the way its composer does: a running one gets it as the person prefers. */
export function useSendText(source: BosunDataSource, threadId: ThreadId): (text: string) => Promise<void> {
  const { duringRun } = usePreferences();
  return text => {
    if (!source.thread(threadId)?.summary.running) return source.sendMessage(threadId, text);
    return duringRun === "queue" ? source.queueMessage(threadId, text) : source.steer(threadId, text);
  };
}

export interface NoteRecipient {
  /** The thread that started this one. */
  parentId: ThreadId;
  /** What this subtask is called, for the parent to know what the notes are about. */
  title: string;
  value: SubtaskReplyTarget;
  onChange: (value: SubtaskReplyTarget) => void;
  onOpenParent?: (() => void) | undefined;
}

/** The notes that go with the next message, above the composer. Those on a subtask can go to its main thread instead. */
export function DiffNotesBar({ source, threadId, desktop, recipient }: {
  source: BosunDataSource; threadId: ThreadId; desktop: boolean; recipient?: NoteRecipient | undefined;
}) {
  const notes = useDiffNotes(threadId);
  const toParent = recipient?.value === "parent";
  const sendText = useSendText(source, toParent ? recipient.parentId : threadId);
  const [sent, setSent] = useState(0);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const waiting = notes.length > 0;
  useEffect(() => {
    if (waiting) setSent(0);
  }, [waiting]);
  const dock = desktop ? "bosun-approval-dock bosun-approval-dock--desktop" : "bosun-approval-dock";
  if (!waiting) {
    if (sent === 0) return null;
    return (
      <div className={dock}>
        <div className="composer-inner bosun-notes" data-testid="diff-notes-sent" role="status">
          <div className="bosun-notes__row">
            <span>{sent} 条批注已发给主线程</span>
            {recipient?.onOpenParent && (
              <button type="button" className="btn btn--secondary btn--sm" data-testid="diff-notes-open-parent" onClick={recipient.onOpenParent}>打开主线程</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const send = () => {
    setError(null);
    const count = notes.length;
    sendWithDiffNotes(threadId, toParent ? `关于子任务“${recipient.title}”的改动：` : "", sendText).then(
      () => setSent(toParent ? count : 0),
      (err: unknown) => setError(err instanceof Error && err.message ? err.message : "请稍后重试。"),
    );
  };

  const finishEditing = () => {
    if (editing && !editing.text.trim()) removeDiffNote(threadId, editing.id);
    setEditing(null);
  };

  return (
    <div className={dock} data-testid="diff-notes">
      <div className="composer-inner bosun-notes">
        <div className="bosun-notes__row">
          <button type="button" className="bosun-notes__toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {open ? <ChevronDown size={14} strokeWidth={1.8} /> : <ChevronRight size={14} strokeWidth={1.8} />}
            <span className="tabular">{notes.length} 条批注</span>
            <span className="bosun-notes__hint">{toParent ? "不随这里的消息发送" : "随下一条消息发送"}</span>
          </button>
          {recipient && (
            <ChoiceSelect ariaLabel="批注发给" testId="diff-notes-recipient" value={recipient.value} onChange={recipient.onChange}
              options={[{ value: "child", label: "发给子任务" }, { value: "parent", label: "发给主线程" }]} />
          )}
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
