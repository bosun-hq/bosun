import React, { useRef, useState } from "react";
import {
  canMarkTask,
  setTaskDone,
  setTaskGroup,
  type BosunDataSource,
  type WorkTask,
} from "@bosun/client-core";
import { TicketModal } from "./TicketModal.tsx";
import { ActionButton } from "./kit.tsx";

const GROUP_MAX = 64;

const errorText = (err: unknown) => (err instanceof Error && err.message ? err.message : "没有保存，请重试。");

/** Marks a task as finished or not, and puts it into a group of the person's own. */
export function TaskMarks({ task, source, groups }: { task: WorkTask; source: BosunDataSource; groups: readonly string[] }) {
  const [busy, setBusy] = useState(false);
  const pressed = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [grouping, setGrouping] = useState(false);
  if (!canMarkTask(source, task)) return null;

  const done = task.status === "done";
  // What an agent still works on or asks for is not for the person to call finished.
  const settled = task.status !== "running" && (task.status !== "needs_you" || Boolean(task.subtask));
  const archived = !task.ticket && source.threads().some(t => t.id === task.threadId && t.archived);
  const mark = async () => {
    if (pressed.current) return;
    pressed.current = true;
    setBusy(true);
    setError(null);
    try {
      await setTaskDone(source, task, !done);
    } catch (err) {
      setError(errorText(err));
    } finally {
      pressed.current = false;
      setBusy(false);
    }
  };
  return (
    <span className="bosun-ticket__actions" data-testid={`task-marks:${task.id}`}>
      {error && <span className="bosun-new-project__caption" role="alert">{error}</span>}
      <button type="button" data-testid={`task-group-set:${task.id}`} className="btn btn--ghost btn--sm" aria-haspopup="dialog" onClick={() => setGrouping(true)}>
        {task.group ?? "分组"}
      </button>
      {settled && !archived && (
        <ActionButton type="button" data-testid={`task-done:${task.id}`} className="btn btn--ghost btn--sm" busy={busy} disabled={busy} onClick={() => mark()}>
          {busy ? "正在保存…" : done ? "标为未完成" : "标为完成"}
        </ActionButton>
      )}
      {grouping && (
        <GroupDialog
          title="放进分组"
          name={task.group ?? ""}
          groups={groups}
          onSave={name => setTaskGroup(source, task, name)}
          onClose={() => setGrouping(false)}
          removable={Boolean(task.group)}
        />
      )}
    </span>
  );
}

/** Asks for the name of a group, and offers the ones that exist. */
export function GroupDialog({
  title,
  name,
  groups,
  removable = false,
  onSave,
  onClose,
}: {
  title: string;
  name: string;
  groups: readonly string[];
  removable?: boolean;
  onSave: (name: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (next: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(next);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  const wanted = text.trim();
  return (
    <TicketModal
      title={title}
      testId="task-group-dialog"
      busy={busy}
      onClose={onClose}
      onSubmit={() => {
        if (wanted && wanted !== name) return save(wanted);
      }}
      footer={
        <>
          {removable && (
            <ActionButton type="button" className="btn btn--ghost bosun-ticket__delete" data-testid="task-group-remove" disabled={busy} onClick={() => save(null)}>
              移出分组
            </ActionButton>
          )}
          <ActionButton type="submit" className="btn btn--primary" data-testid="task-group-save" disabled={busy || !wanted || wanted === name}>
            {busy ? "正在保存…" : "保存"}
          </ActionButton>
        </>
      }
    >
      <label className="bosun-form-field">
        <span className="bosun-form-field__label">分组名称</span>
        <input className="field" autoFocus data-testid="task-group-name" value={text} maxLength={GROUP_MAX} disabled={busy} onChange={e => setText(e.target.value)} />
      </label>
      {groups.some(g => g !== name) && (
        <div className="bosun-overview-projects" role="group" aria-label="已有的分组">
          {groups.filter(g => g !== name).map(g => (
            <button key={g} type="button" className={`bosun-pill-btn${g === wanted ? " bosun-pill-btn--active" : ""}`} disabled={busy} onClick={() => setText(g)}>
              {g}
            </button>
          ))}
        </div>
      )}
      {error && <p className="bosun-new-project__caption" role="alert">{error}</p>}
    </TicketModal>
  );
}
