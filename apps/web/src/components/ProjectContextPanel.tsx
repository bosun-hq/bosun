import React, { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import {
  applyContextEdit,
  EMPTY_PROJECT_CONTEXT,
  formatRelativeTime,
  type BosunDataSource,
  type ProjectContext,
  type ProjectContextEdit,
  type ProjectDecision,
  type ProjectHome,
  type ThreadId,
} from "@bosun/client-core";

const MAX_BYTES = 64 * 1024;

interface Draft {
  /** What the user saw when they started to edit. */
  base: ProjectContext;
  edit: ProjectContextEdit;
}

// Kept while the app is open, so that looking something up in another Thread does not lose what was typed.
const drafts = new Map<ThreadId, Draft>();

/** What every Thread of the project starts from: its goal, its rules and what was decided. */
export function ProjectContextPanel({
  source,
  home,
  onOpenThread,
  onOpenChat,
}: {
  source: BosunDataSource;
  home: ProjectHome;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenChat: () => void;
}) {
  const { chat } = home;
  if (!chat) {
    return (
      <div className="bosun-project-context" data-testid="project-context">
        <p className="bosun-project-context__note">在对话里发出第一条消息后，就可以填写项目的目标和规则。</p>
        <button type="button" className="btn btn--secondary" onClick={onOpenChat}>
          去对话
        </button>
      </div>
    );
  }
  // The chat gets a new ID when it moves to another machine. What was typed belongs to the project.
  const draftId = chat.earlier?.[0]?.id ?? chat.id;
  return <ContextForm key={draftId} source={source} draftId={draftId} chatId={chat.id} context={chat.projectContext ?? EMPTY_PROJECT_CONTEXT} onOpenThread={onOpenThread} />;
}

function ContextForm({
  source,
  draftId,
  chatId,
  context,
  onOpenThread,
}: {
  source: BosunDataSource;
  draftId: ThreadId;
  /** Where to save. */
  chatId: ThreadId;
  context: ProjectContext;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(() => drafts.get(draftId) ?? null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const edit = draft?.edit ?? {};
  const update = (next: ProjectContextEdit | null) => {
    const value = next && { base: draft?.base ?? context, edit: next };
    if (value) drafts.set(draftId, value);
    else drafts.delete(draftId);
    setDraft(value);
    setError(null);
  };
  const reset = () => {
    update(null);
    setEditing(null);
  };

  const machine = source.machines().find(m => m.id === source.threads().find(t => t.id === chatId)?.location.machineId);
  const blocked = !source.setProjectContext || !machine?.supportsProjectContext
    ? `${machine?.name ?? "这台机器"} 上的 Bosun 版本还不支持项目上下文，请先升级。`
    : !machine.online || source.connection() !== "connected"
      ? `${machine.name} 离线，重新连接后可以修改。`
      : null;

  const merged = applyContextEdit(context, edit, draft?.base);
  const same = (a: ProjectContext, b: ProjectContext) =>
    JSON.stringify([a.goal, a.rules, a.decisions]) === JSON.stringify([b.goal, b.rules, b.decisions]);
  const dirty = !same(merged, applyContextEdit(context, {}));
  const tooLong = new TextEncoder().encode(JSON.stringify(merged)).length > MAX_BYTES;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await source.setProjectContext!(chatId, merged);
      reset();
    } catch (err) {
      const conflict = (err as { code?: unknown })?.code === "conflict";
      setError(
        conflict
          ? "项目内容刚在别处改过，现在显示的是最新版本，你的修改还在。确认后请再保存一次。"
          : err instanceof Error
            ? err.message
            : "保存失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  };

  const field = (name: "goal" | "rules", label: string, placeholder: string) => (
    <label className="bosun-form-field">
      <span className="bosun-form-field__label">{label}</span>
      <textarea
        className="field"
        data-testid={`project-context-${name}`}
        placeholder={placeholder}
        disabled={Boolean(blocked) || busy}
        value={edit[name] ?? context[name]}
        onChange={e => update({ ...edit, [name]: e.target.value })}
      />
      {draft && edit[name] !== undefined && draft.base[name] !== context[name] && (
        <span className="bosun-project-context__note" role="status">
          这一项刚在别处改过，保存后会以你写的为准。
        </span>
      )}
    </label>
  );

  const current = new Map(context.decisions.map(d => [d.id, d.text]));
  // An added decision that already reached the project is edited like any other.
  const isAdded = (id: string) => !current.has(id) && edit.added?.some(d => d.id === id);
  const setDecision = (id: string, text: string) => {
    if (isAdded(id)) update({ ...edit, added: edit.added!.map(d => (d.id === id ? { ...d, text } : d)) });
    else update({ ...edit, decisions: { ...edit.decisions, [id]: text } });
  };
  const removeDecision = (id: string) => {
    if (isAdded(id)) update({ ...edit, added: edit.added!.filter(d => d.id !== id) });
    else update({ ...edit, decisions: { ...edit.decisions, [id]: "" } });
    if (editing === id) setEditing(null);
  };
  const addDecision = () => {
    const id = `dec_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    update({ ...edit, added: [...(edit.added ?? []), { id, text: "", ts: Date.now() }] });
    setEditing(id);
  };

  const added = new Map((edit.added ?? []).map(d => [d.id, d.text]));
  const base = new Map(draft?.base.decisions.map(d => [d.id, d.text]));
  const editedText = (id: string) => edit.decisions?.[id] ?? added.get(id);
  /** What happened elsewhere to a decision the user has an unsaved change for. */
  const changedElsewhere = (id: string): string | null => {
    const text = edit.decisions?.[id];
    if (text === undefined || !base.has(id) || current.get(id) === base.get(id)) return null;
    if (!current.has(id)) return "这一项刚在别处删除，保存后会以你写的为准。";
    if (current.get(id) === text) return null;
    return text ? "这一项刚在别处改过，保存后会以你写的为准。" : "这一项刚在别处改过，保存后会删除。";
  };
  const rows: ProjectDecision[] = [
    // A decision the user removed is shown again when it changed elsewhere, so that the newer text is not deleted unseen.
    ...context.decisions
      .map(d => ({ ...d, text: d.id !== editing && changedElsewhere(d.id) ? editedText(d.id) || d.text : (editedText(d.id) ?? d.text) }))
      .filter(d => d.text || d.id === editing),
    ...(draft?.base.decisions ?? [])
      .filter(d => !current.has(d.id) && (edit.decisions?.[d.id] || (d.id === editing && edit.decisions?.[d.id] !== undefined)))
      .map(d => ({ ...d, text: edit.decisions![d.id]! })),
    ...(edit.added ?? []).filter(d => !current.has(d.id)),
  ];
  const elsewhereNote = (id: string) => {
    const text = changedElsewhere(id);
    return (
      text && (
        <span className="bosun-project-context__note" role="status">
          {text}
        </span>
      )
    );
  };
  const threads = new Map(source.threads().map(t => [t.id, t.title]));

  return (
    <form
      className="bosun-project-context"
      data-testid="project-context"
      onSubmit={e => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="bosun-project-context__note">项目里的每个线程开始时都会读到这些内容。</p>
      {field("goal", "目标", "把首页接口的响应时间降到 200 毫秒以内")}
      {field("rules", "规则", "改数据库结构前先问我")}

      <section className="bosun-form-field" aria-labelledby="project-decisions">
        <h2 id="project-decisions" className="bosun-form-field__label">
          决定
        </h2>
        {rows.length > 0 && (
          <ul className="bosun-project-context__decisions">
            {rows.map(d => (
              <li key={d.id} data-testid={`project-decision:${d.id}`}>
                {editing === d.id ? (
                  <span className="bosun-project-context__edited">
                    <textarea
                      className="field"
                      autoFocus
                      aria-label="决定"
                      data-testid="project-decision-input"
                      placeholder="缓存用 Redis，不用进程内缓存"
                      disabled={busy}
                      value={d.text}
                      onChange={e => setDecision(d.id, e.target.value)}
                    />
                    {elsewhereNote(d.id)}
                  </span>
                ) : (
                  <div className="bosun-project-context__decision">
                    <p>{d.text}</p>
                    {elsewhereNote(d.id)}
                    <span className="bosun-project-context__note">
                      {d.thread && threads.has(d.thread) ? (
                        <button type="button" onClick={() => onOpenThread(d.thread!)}>
                          {threads.get(d.thread)}
                        </button>
                      ) : (
                        <span>{d.thread ? "来自一个线程" : "由你添加"}</span>
                      )}
                      <span className="tabular">{formatRelativeTime(d.ts)}</span>
                    </span>
                  </div>
                )}
                {!blocked && (
                  <span className="bosun-project-context__actions">
                    {editing !== d.id && (
                      <button type="button" className="bosun-icon-btn" aria-label={`修改决定：${d.text}`} disabled={busy} onClick={() => setEditing(d.id)}>
                        <Pencil size={16} strokeWidth={1.8} />
                      </button>
                    )}
                    <button type="button" className="bosun-icon-btn" aria-label={`删除决定：${d.text}`} disabled={busy} onClick={() => removeDecision(d.id)}>
                      <Trash2 size={16} strokeWidth={1.8} />
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {rows.length === 0 && <p className="bosun-project-context__note">还没有决定。线程得出长期有效的结论时，会记在这里。</p>}
        {!blocked && (
          <button type="button" className="bosun-new-project__add" data-testid="project-decision-add" disabled={busy} onClick={addDecision}>
            <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
            <span>添加决定</span>
          </button>
        )}
      </section>

      {(blocked || error || tooLong) && (
        <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="project-context-caption">
          {error ?? blocked ?? "内容超过 64 KB，请精简后再保存。"}
        </p>
      )}
      {(dirty || editing) && !blocked && (
        <div className="bosun-project-context__foot">
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={reset}>
            放弃修改
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            data-testid="project-context-save"
            aria-busy={busy || undefined}
            disabled={busy || tooLong || !dirty}
          >
            {busy ? "正在保存…" : "保存"}
          </button>
        </div>
      )}
    </form>
  );
}
