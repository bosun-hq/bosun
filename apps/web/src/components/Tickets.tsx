import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  briefBytes,
  briefHeadline,
  buildModelChoice,
  defaultMachine,
  formatRelativeTime,
  lastMachineOf,
  MAX_BRIEF_BYTES,
  MAX_TICKET_TITLE,
  newTicketId,
  runtimeCatalogs,
  strictestMode,
  type BosunDataSource,
  type CreateThreadInput,
  type Machine,
  type MachineId,
  type ModelCatalog,
  type ProjectHome,
  type ProjectTicket,
  type RuntimeId,
  type ThreadId,
} from "@bosun/client-core";
import { unsentStart, type UnsentStart } from "../screens/NewThreadScreen.tsx";
import { ChoiceSelect } from "./FormControls.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { useModalFocus } from "./useModalFocus.ts";

/** Why tickets of this project cannot be written now. */
export function ticketsBlocked(source: BosunDataSource, home: ProjectHome): string | null {
  if (!home.chat) return "先在对话里发出第一条消息，才能记下以后要做的事。";
  const machine = source.machines().find(m => m.id === home.chat!.location.machineId);
  if (!source.saveTicket || !machine?.supportsProjectTickets) {
    return `${machine?.name ?? home.chat.location.machineName} 上的 Bosun 版本还不支持待做，请先升级。`;
  }
  return machine.online && source.connection() === "connected" ? null : `${machine.name} 离线，重新连接后可以修改。`;
}

interface Choice {
  machineId?: MachineId | undefined;
  runtimeId?: RuntimeId | undefined;
  model?: string | undefined;
}

interface Start {
  machine?: Machine;
  catalogs: ModelCatalog[];
  catalog?: ModelCatalog;
  model?: string;
  /** Why it cannot start there. */
  reason?: string;
  input?: Omit<CreateThreadInput, "text">;
}

/**
 * Where a ticket would run and with what: what the user picked, and otherwise the project's usual machine and the
 * agent of its main chat.
 */
export function ticketStart(source: BosunDataSource, home: ProjectHome, choice: Choice = {}): Start {
  const { members, chat } = home;
  const machines = source.machines();
  const threads = source.threads();
  const own = new Set(threads
    .filter(t => t.id === chat?.id || (chat && t.homeThreadId === chat.id)
      || members.some(m => m.machineId === t.location.machineId && m.projectId === t.location.projectId))
    .map(t => t.id));
  const machine = machines.find(m => m.id === choice.machineId) ?? defaultMachine(members, machines, lastMachineOf(threads, id => own.has(id)));
  if (!machine) return { catalogs: [], reason: "还没有已连接的机器。" };

  const catalogs = runtimeCatalogs(machine);
  const catalog = catalogs.find(c => c.runtimeId === choice.runtimeId)
    ?? catalogs.find(c => c.runtimeId === chat?.location.runtimeId) ?? catalogs[0];
  const project = machine.projects.find(p => members.some(m => m.machineId === machine.id && m.projectId === p.id));
  const reason = source.connection() !== "connected"
    ? "当前已离线，重新连接后可以开始。"
    : !machine.online
      ? `${machine.name} 离线，请换一台机器。`
      : members.length > 0 && !project
        ? `${machine.name} 上还没有这个仓库，请换一台机器。`
        : !catalog
          ? `${machine.name} 上没有可用的 Agent。`
          : undefined;
  if (!catalog) return { machine, catalogs, ...(reason ? { reason } : {}) };

  const wanted = choice.model ?? (catalog.runtimeId === chat?.location.runtimeId ? chat.location.model : undefined);
  const picked = buildModelChoice(catalog, catalog.models.some(m => m.id === wanted) ? wanted : undefined);
  const cap = machine.permissionCaps?.[catalog.runtimeId] ?? machine.permissionCap;
  return {
    machine,
    catalogs,
    catalog,
    ...(picked.model ? { model: picked.model } : {}),
    ...(reason ? { reason } : {
      input: {
        machineId: machine.id,
        ...(project ? { projectId: project.id } : {}),
        workspaceMode: project ? "worktree" : "scratch",
        runtimeId: catalog.runtimeId,
        ...(picked.model ? { model: picked.model } : {}),
        ...(picked.effort ? { effort: picked.effort } : {}),
        permissionMode: catalog.runtimeId === "agy" ? "approval_required" : strictestMode("auto_edit", cap),
      },
    }),
  };
}

/** Work that was written down for later. One press starts it as a Thread. */
export function TicketRow({
  source,
  home,
  usual,
  ticket,
  code,
  line,
  projectName,
  onOpenThread,
  onCreatedUnsent,
}: {
  source: BosunDataSource;
  home: ProjectHome;
  /** Where one press starts it, from `ticketStart`. */
  usual: Start;
  ticket: ProjectTicket;
  code: string;
  /** Shows it on one line. */
  line: boolean;
  projectName?: string;
  onOpenThread: (threadId: ThreadId) => void;
  onCreatedUnsent?: (unsent: UnsentStart) => void;
}) {
  const [dialog, setDialog] = useState<"edit" | "start" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (input: Omit<CreateThreadInput, "text">) => {
    setBusy(true);
    setError(null);
    const text = ticket.title;
    try {
      const id = await source.createThread({
        ...input,
        home: home.chat!.id,
        title: ticket.title,
        ticket: ticket.id,
        ...(ticket.text.trim() ? { brief: { text: ticket.text, by: ticket.by } } : {}),
        text,
      });
      setDialog(null);
      onOpenThread(id);
    } catch (err) {
      // A machine that keeps no brief was to get the text with the first message.
      const keepsBrief = source.machines().find(m => m.id === input.machineId)?.supportsThreadBrief;
      const unsent = unsentStart(err, keepsBrief ? text : [text, ticket.text].filter(part => part.trim()).join("\n\n"));
      if (unsent && onCreatedUnsent) onCreatedUnsent(unsent);
      else if (unsent) onOpenThread(unsent.threadId);
      else setError(err instanceof Error && err.message ? err.message : "没有开始，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const latest = briefHeadline(ticket.text);
  const meta = [line ? null : code, projectName, `${ticket.by === "agent" ? "Agent " : ""}${formatRelativeTime(ticket.createdAt)}记下`].filter(Boolean).join(" · ");
  const actions = (
    <span className="bosun-ticket__actions">
      <button type="button" data-testid={`ticket-choose:${ticket.id}`} className="btn btn--ghost btn--sm" aria-haspopup="dialog" disabled={busy} onClick={() => setDialog("start")}>
        选择机器
      </button>
      <button
        type="button"
        data-testid={`ticket-start:${ticket.id}`}
        className="btn btn--secondary btn--sm"
        aria-busy={(busy && !dialog) || undefined}
        disabled={busy}
        {...(usual.input ? { title: `在 ${usual.machine!.name} 上用 ${usual.catalog!.runtime} 开始` } : {})}
        onClick={() => (usual.input ? void start(usual.input) : setDialog("start"))}
      >
        {busy && !dialog ? "正在开始…" : "开始"}
      </button>
    </span>
  );
  return (
    <div data-testid={`ticket:${ticket.id}`} className={line ? "bosun-task-line" : "bosun-task-row"}>
      {line ? (
        <div className="bosun-task-line__row">
          <button
            type="button"
            data-testid={`ticket-open:${ticket.id}`}
            className="bosun-task-line__open"
            aria-haspopup="dialog"
            title={[ticket.title, latest, meta].filter(Boolean).join("\n")}
            onClick={() => setDialog("edit")}
          >
            <span className="bosun-task-line__code">{code}</span>
            <TaskStatusIcon status="todo" size={16} />
            <span className="truncate bosun-task-line__title">{ticket.title}</span>
          </button>
          {actions}
        </div>
      ) : (
        <div className="bosun-task-row__thread bosun-ticket">
          <TaskStatusIcon status="todo" />
          <button type="button" data-testid={`ticket-open:${ticket.id}`} className="bosun-task-row__link" aria-haspopup="dialog" onClick={() => setDialog("edit")}>
            <span className="truncate bosun-task-row__title">{ticket.title}</span>
            {latest && <span className="truncate bosun-task-row__latest">{latest}</span>}
            <span className="truncate bosun-task-row__meta">{meta}</span>
          </button>
          {actions}
        </div>
      )}
      {error && !dialog && <p className="bosun-new-project__caption" role="alert">{error}</p>}
      {dialog === "edit" && <TicketDialog source={source} home={home} ticket={ticket} onClose={() => setDialog(null)} />}
      {dialog === "start" && (
        <StartTicketDialog source={source} home={home} ticket={ticket} busy={busy} error={error} onStart={start} onClose={() => {
          setDialog(null);
          setError(null);
        }} />
      )}
    </div>
  );
}

function TicketModal({
  title,
  testId,
  busy,
  onClose,
  onSubmit,
  footer,
  children,
}: {
  title: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(dialog);
  const close = () => {
    if (!busy) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  useEffect(() => {
    if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, []);
  return (
    <div
      className="bosun-modal-backdrop"
      data-testid={testId}
      onMouseDown={e => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        ref={dialog}
        className="bosun-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onSubmit={e => {
          e.preventDefault();
          e.stopPropagation();
          onSubmit();
        }}
      >
        <header className="bosun-modal__head">
          <h2 className="bosun-modal__title">{title}</h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={close} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <div className="bosun-modal__body">{children}</div>
        <footer className="bosun-modal__foot">{footer}</footer>
      </form>
    </div>
  );
}

interface TicketDraft {
  id: string;
  title: string;
  text: string;
  /** What was there when the user started to write. For a new ticket, what was last sent. */
  base: Written;
}

type Written = Pick<ProjectTicket, "title" | "text">;

const sameText = (a: Written, b: Written) => a.title.trim() === b.title.trim() && a.text.trim() === b.text.trim();

// Kept while the app is open, so that closing the window does not lose what was typed.
const drafts = new Map<string, TicketDraft>();

/** Writes down work for later, or changes what was written. */
export function TicketDialog({
  source,
  home,
  ticket,
  onClose,
}: {
  source: BosunDataSource;
  home: ProjectHome;
  ticket?: ProjectTicket;
  onClose: () => void;
}) {
  const draftKey = ticket?.id ?? `new:${home.key}`;
  const written: Written = { title: ticket?.title ?? "", text: ticket?.text ?? "" };
  const [newId] = useState(newTicketId);
  const [typed, setTyped] = useState(() => drafts.get(draftKey));
  const draft: TicketDraft = typed ?? { id: ticket?.id ?? newId, ...written, base: written };
  // A new ticket can be there already: its first save arrived, but the answer did not.
  const current = ticket ?? home.chat?.tickets?.find(t => t.id === draft.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const blocked = ticketsBlocked(source, home);
  const dirty = draft.title !== written.title || draft.text !== written.text;
  const changedElsewhere = dirty && current && !sameText(draft.base, current) && !sameText(draft, current);
  const tooLong = briefBytes(draft.text) > MAX_BRIEF_BYTES;
  const ready = !blocked && !busy && !tooLong && dirty && Boolean(draft.title.trim());

  const update = (change: Partial<TicketDraft>) => {
    const next = { ...draft, ...change };
    drafts.set(draftKey, next);
    setTyped(next);
    setError(null);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      drafts.delete(draftKey);
      onClose();
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      setError(code === "conflict"
        ? "刚在别处改过。确认后请再保存一次，会以你写的为准。"
        : code === "unknown_item"
          ? "已经在别处开始或删除了。"
          : err instanceof Error ? err.message : "没有保存，请重试。");
      setBusy(false);
    }
  };
  const save = () => {
    if (!ready) return;
    const { id } = draft;
    const text = { title: draft.title.trim(), text: draft.text.trim() };
    if (!ticket) update({ base: text });
    void run(async () => {
      if (!current || !sameText(text, current)) await source.saveTicket!(home.chat!.id, { id, rev: current?.rev ?? 0, ...text });
    });
  };

  return (
    <TicketModal
      title={ticket ? "待做的线程" : "记到待做"}
      testId="ticket-dialog"
      busy={busy}
      onClose={onClose}
      onSubmit={save}
      footer={deleting ? (
        <>
          <span className="bosun-modal__question" role="alert">删除这一条？</span>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setDeleting(false)}>保留</button>
          <button type="button" className="btn btn--danger" data-testid="ticket-delete-confirm" disabled={busy} onClick={() => void run(() => source.deleteTicket!(home.chat!.id, ticket!.id))}>
            删除
          </button>
        </>
      ) : (
        <>
          {ticket && !blocked && (
            <button type="button" className="btn btn--ghost bosun-ticket__delete" data-testid="ticket-delete" disabled={busy} onClick={() => setDeleting(true)}>
              删除
            </button>
          )}
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => {
            drafts.delete(draftKey);
            onClose();
          }}>
            {dirty ? "放弃修改" : "取消"}
          </button>
          <button type="submit" className="btn btn--primary" data-testid="ticket-save" aria-busy={busy || undefined} disabled={!ready}>
            {busy ? "正在保存…" : "保存"}
          </button>
        </>
      )}
    >
      <label className="bosun-form-field">
        <span className="bosun-form-field__label">要做什么</span>
        <input
          className="field"
          data-testid="ticket-title"
          autoFocus={!ticket}
          maxLength={MAX_TICKET_TITLE}
          placeholder="推送支持免打扰时段"
          disabled={Boolean(blocked) || busy}
          value={draft.title}
          onChange={e => update({ title: e.target.value })}
        />
      </label>
      <label className="bosun-form-field">
        <span className="bosun-form-field__label">
          需求文档<em>可选</em>
        </span>
        <textarea
          className="field bosun-ticket__text"
          data-testid="ticket-text"
          placeholder="写清为什么要做、怎样算完成。开始后 Agent 会按它工作。"
          disabled={Boolean(blocked) || busy}
          value={draft.text}
          onChange={e => update({ text: e.target.value })}
        />
      </label>
      {changedElsewhere && !error && (
        <p className="bosun-project-context__note" role="status">刚在别处改过，保存后会以你写的为准。</p>
      )}
      {(blocked || error || tooLong) && (
        <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="ticket-caption">
          {error ?? blocked ?? "内容超过 64 KB，请精简后再保存。"}
        </p>
      )}
    </TicketModal>
  );
}

function StartTicketDialog({
  source,
  home,
  ticket,
  busy,
  error,
  onStart,
  onClose,
}: {
  source: BosunDataSource;
  home: ProjectHome;
  ticket: ProjectTicket;
  busy: boolean;
  error: string | null;
  onStart: (input: Omit<CreateThreadInput, "text">) => void;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<Choice>({});
  const start = ticketStart(source, home, choice);
  const { machine, catalog, catalogs } = start;
  return (
    <TicketModal
      title={ticket.title}
      testId="ticket-start-dialog"
      busy={busy}
      onClose={onClose}
      onSubmit={() => start.input && !busy && onStart(start.input)}
      footer={
        <>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn btn--primary" data-testid="ticket-start-confirm" aria-busy={busy || undefined} disabled={busy || !start.input}>
            {busy ? "正在开始…" : "开始"}
          </button>
        </>
      }
    >
      <div className="bosun-form-field">
        <span className="bosun-form-field__label">机器</span>
        <ChoiceSelect
          fullWidth
          align="start"
          ariaLabel="机器"
          testId="ticket-machine"
          disabled={busy}
          value={machine?.id ?? ""}
          options={source.machines().map(m => ({ value: m.id, label: m.online ? m.name : `${m.name}（离线）`, disabled: !m.online }))}
          onChange={machineId => setChoice({ ...choice, machineId })}
        />
      </div>
      <div className="bosun-form-field">
        <span className="bosun-form-field__label">Agent</span>
        <ChoiceSelect<string>
          fullWidth
          align="start"
          ariaLabel="Agent"
          testId="ticket-runtime"
          disabled={busy}
          value={catalog?.runtimeId ?? ""}
          options={catalogs.map(c => ({ value: c.runtimeId, label: c.runtime }))}
          onChange={id => setChoice({ machineId: choice.machineId, runtimeId: id as RuntimeId })}
        />
      </div>
      {catalog && catalog.models.length > 0 && (
        <div className="bosun-form-field">
          <span className="bosun-form-field__label">模型</span>
          <ChoiceSelect
            fullWidth
            align="start"
            ariaLabel="模型"
            testId="ticket-model"
            disabled={busy}
            value={start.model ?? ""}
            options={catalog.models.map(m => ({ value: m.id, label: m.name }))}
            onChange={model => setChoice({ ...choice, runtimeId: catalog.runtimeId, model })}
          />
        </div>
      )}
      {(error || start.reason) && (
        <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="ticket-start-caption">
          {error ?? start.reason}
        </p>
      )}
    </TicketModal>
  );
}
