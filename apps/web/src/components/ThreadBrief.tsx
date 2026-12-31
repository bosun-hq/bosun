import React, { useEffect, useRef, useState } from "react";
import { FileText, X } from "lucide-react";
import {
  briefBytes,
  briefHeadline,
  canHaveBrief,
  diffTexts,
  formatRelativeTime,
  isThreadHandedOver,
  MAX_BRIEF_BYTES,
  type BosunDataSource,
  type ThreadBrief,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";
import { composes } from "./composing.ts";
import { DiffView } from "./DiffView.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { StatusDot } from "./Primitives.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import { ActionButton } from "./kit.tsx";

const NO_BRIEF: ThreadBrief = { rev: 0, text: "", by: "user", ts: 0 };
const SEEN_KEY = "bosun.briefs.seen";
const SEEN_MAX = 200;

/** The version of each brief that was last open on this device. */
function readSeen(): [ThreadId, number][] {
  try {
    const seen: unknown = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "[]");
    return Array.isArray(seen) ? seen : [];
  } catch {
    return [];
  }
}

function markSeen(id: ThreadId, rev: number): void {
  try {
    const others = readSeen().filter(([known]) => known !== id);
    window.localStorage.setItem(SEEN_KEY, JSON.stringify([...others, [id, rev]].slice(-SEEN_MAX)));
  } catch {
    // Only the mark is lost.
  }
}

interface Draft {
  /** The text that the user started to edit. */
  base: string;
  text: string;
}

// Kept while the app is open, so that looking something up in another Thread does not lose what was typed.
const drafts = new Map<ThreadId, Draft>();

/** One line under a Thread's header that opens its brief: what the Thread has to do and why. */
export function ThreadBriefBar({ source, threadId }: { source: BosunDataSource; threadId: ThreadId }) {
  const [open, setOpen] = useState(false);
  const threads = source.threads();
  // A Thread that moved shows its brief before the new machine has written it.
  const thread = threads.find(t => t.id === threadId) ?? source.thread(threadId)?.summary;
  if (!thread) return null;
  const { brief } = thread;
  const machine = source.machines().find(m => m.id === thread.location.machineId);
  const editable = Boolean(source.setThreadBrief && machine?.supportsThreadBrief && canHaveBrief(thread, threads));
  if (!brief?.text && !editable) return null;

  const unseen = Boolean(brief?.text) && brief!.by === "agent" && (new Map(readSeen()).get(thread.id) ?? 0) < brief!.rev;
  const close = () => {
    if (brief) markSeen(thread.id, brief.rev);
    setOpen(false);
  };
  return (
    <>
      <button type="button" className="bosun-thread-pr bosun-brief-bar" data-testid="thread-brief" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <FileText size={14} strokeWidth={1.8} aria-hidden="true" />
        <span className="bosun-brief-bar__label">需求文档</span>
        <span className="truncate">{brief?.text ? briefHeadline(brief.text) : "还没有，点这里写"}</span>
        {brief?.text && (
          <span className="bosun-brief-bar__when tabular">
            {unseen && <StatusDot tone="info" />}
            {brief.by === "agent" ? "智能体 " : ""}
            {formatRelativeTime(brief.ts)}更新
          </span>
        )}
      </button>
      {open && <ThreadBriefDialog source={source} thread={thread} editable={editable} onClose={close} />}
    </>
  );
}

function ThreadBriefDialog({
  source,
  thread,
  editable,
  onClose,
}: {
  source: BosunDataSource;
  thread: ThreadSummary;
  editable: boolean;
  onClose: () => void;
}) {
  const draftId = thread.earlier?.[0]?.id ?? thread.id;
  const brief = thread.brief ?? NO_BRIEF;
  const before = thread.briefBefore;
  const machine = source.machines().find(m => m.id === thread.location.machineId);
  const blocked = !editable
    ? "这个线程不能修改需求文档。"
    : thread.location.machineRemoved || isThreadHandedOver(thread)
      ? "这个线程已经不在这台机器上，不能修改。"
      : !machine?.online || source.connection() !== "connected"
        ? `${machine?.name ?? thread.location.machineName} 离线，重新连接后可以修改。`
        : null;

  const [draft, setDraft] = useState<Draft | null>(
    () => drafts.get(draftId) ?? (brief.text || blocked ? null : { base: "", text: "" }),
  );
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(dialog);

  const update = (next: Draft | null) => {
    if (next && next.text !== next.base) drafts.set(draftId, next);
    else drafts.delete(draftId);
    setDraft(next);
    setError(null);
    setComparing(false);
  };
  const close = () => {
    if (!busy) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !composes(e)) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const save = async (text: string) => {
    setBusy(true);
    setError(null);
    try {
      await source.setThreadBrief!(thread.id, { rev: brief.rev, text });
      update(null);
      if (!text) onClose();
    } catch (err) {
      const conflict = (err as { code?: unknown })?.code === "conflict";
      setError(conflict
        ? "文档刚在别处改过。看过改动后请再保存一次。"
        : err instanceof Error ? err.message : "保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const changedElsewhere = draft && draft.base !== brief.text;
  const tooLong = Boolean(draft && briefBytes(draft.text) > MAX_BRIEF_BYTES);
  // While the user edits, only what happened elsewhere since then is news.
  const from = draft ? (changedElsewhere ? draft.base : undefined) : before && before.text !== brief.text ? before.text : undefined;

  return (
    <div
      className="bosun-modal-backdrop"
      data-testid="thread-brief-dialog"
      onMouseDown={e => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        ref={dialog}
        className="bosun-modal bosun-brief"
        role="dialog"
        aria-modal="true"
        aria-labelledby="thread-brief-title"
        tabIndex={-1}
        onSubmit={e => {
          e.preventDefault();
          if (draft && !blocked && !tooLong && !busy) void save(draft.text.trim());
        }}
      >
        <header className="bosun-modal__head">
          <h2 id="thread-brief-title" className="bosun-modal__title">需求文档</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={close} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>

        <div className="bosun-modal__body">
          <p className="bosun-project-context__note bosun-brief__note">
            <span>
              {brief.rev > 0 && brief.ts > 0
                ? `${brief.by === "agent" ? "智能体" : "你"} ${formatRelativeTime(brief.ts)}更新。`
                : "写清要做什么、为什么。"}
              智能体每轮都按它工作。
            </span>
            {from !== undefined && (
              <button type="button" data-testid="thread-brief-compare" aria-pressed={comparing} onClick={() => setComparing(v => !v)}>
                {comparing ? (draft ? "继续写" : "看全文") : "看改动"}
              </button>
            )}
          </p>
          {changedElsewhere && !comparing && (
            <p className="bosun-project-context__note" role="status">文档刚在别处改过，保存后会以你写的为准。</p>
          )}
          {comparing && from !== undefined ? (
            <DiffView diff={diffTexts("需求文档", from, brief.text)} />
          ) : draft ? (
            <textarea
              className="field bosun-brief__text"
              aria-label="需求文档"
              data-testid="thread-brief-text"
              autoFocus
              placeholder={"## 要做什么\n\n## 为什么\n\n## 怎样算完成"}
              disabled={Boolean(blocked) || busy}
              value={draft.text}
              onChange={e => update({ ...draft, text: e.target.value })}
            />
          ) : (
            <div className="bosun-brief__body" data-testid="thread-brief-body">
              <MarkdownBody markdown={brief.text} />
            </div>
          )}
          {(blocked || error || tooLong) && (
            <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="thread-brief-caption">
              {error ?? blocked ?? "内容超过 64 KB，请精简后再保存。"}
            </p>
          )}
        </div>

        {!blocked && (
          <footer className="bosun-modal__foot">
            {draft ? (
              <>
                <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => (brief.text ? update(null) : (update(null), onClose()))}>
                  {draft.text === draft.base ? "取消" : "放弃修改"}
                </button>
                <ActionButton
                  type="submit"
                  className="btn btn--primary"
                  data-testid="thread-brief-save"
                  busy={busy}
                  disabled={busy || tooLong || draft.text.trim() === brief.text}
                >
                  {busy ? "正在保存…" : "保存"}
                </ActionButton>
              </>
            ) : comparing && before ? (
              <ActionButton type="button" className="btn btn--secondary" data-testid="thread-brief-restore" disabled={busy} onClick={() => save(before.text)}>
                {busy ? "正在恢复…" : "恢复上一版"}
              </ActionButton>
            ) : (
              <button type="button" className="btn btn--secondary" data-testid="thread-brief-edit" onClick={() => update({ base: brief.text, text: brief.text })}>
                修改
              </button>
            )}
          </footer>
        )}
      </form>
    </div>
  );
}
