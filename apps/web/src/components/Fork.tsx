import React, { useState } from "react";
import {
  defaultWorkspace, DIRTY_WORKTREE_REASON, FORK_COPY, forkExcerpt, forkFailureText, forkMachine, forkModes, forkPoints, forkSettleFailureText,
  keptTurns, PERMISSION_MODE_META, projectKey, WORKSPACE_CHOICE_LABEL,
  type AssistantItem, type BosunDataSource, type ForkNotice, type NoticeItem, type PermissionMode, type ThreadId, type ThreadSummary, type UserItem,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { Button, ErrorLine, Modal } from "./kit.tsx";
import { keepWorkspace, rememberedWorkspace } from "./NewThreadWorkspace.tsx";
import "../styles/fork.css";

/** What the person picked: a message, and whether the new thread goes on after it or writes it anew. */
export interface ForkRequest {
  thread: ThreadSummary;
  item: string;
  restart: boolean;
}

/** What a new thread starts with, besides the conversation. */
export interface ForkStart {
  draft: string;
  /** Files of the message, which the draft cannot carry. */
  reattach: readonly string[];
}

function Choices<T extends string>({ name, options, selected, onSelect }: {
  name: string;
  options: readonly { id: T; label: string }[];
  selected: T | undefined;
  onSelect: (id: T) => void;
}) {
  return (
    <div className="fork-choices" role="radiogroup" aria-label={name}>
      {options.map(({ id, label }) => (
        <button key={id} type="button" role="radio" aria-checked={selected === id} data-testid={`fork-choice:${id}`} onClick={() => onSelect(id)}>{label}</button>
      ))}
    </div>
  );
}

/** What the new thread keeps, and what it runs with and where, before the machine is asked for it. */
export function ForkDialog({ source, request: { thread, item, restart }, onClose, onForked }: {
  source: BosunDataSource;
  request: ForkRequest;
  onClose: () => void;
  onForked: (id: ThreadId, start: ForkStart, archive: boolean) => void;
}) {
  const { location } = thread;
  const snapshot = source.thread(thread.id);
  const message = snapshot?.items.find((entry): entry is UserItem | AssistantItem => entry.id === item && (entry.kind === "user" || entry.kind === "assistant"));
  const point = snapshot && forkPoints(snapshot.items, snapshot.summary.running).get(item);
  const machine = forkMachine(thread, source.machines());
  const modes = machine ? forkModes(thread, machine) : [];
  const key = projectKey(location.machineId, location.projectId ?? "");
  const fallback = defaultWorkspace(machine?.projects.find(project => project.id === location.projectId), machine && { ...machine, supportsScratch: false }, rememberedWorkspace(key));
  const [pickedMode, setMode] = useState<PermissionMode>();
  const [pickedWorkspace, setWorkspace] = useState<"main" | "worktree">();
  const [archive, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const mode = pickedMode && modes.includes(pickedMode) ? pickedMode : modes.at(-1);
  const workspace = pickedWorkspace ?? (fallback.choice === "worktree" ? "worktree" : "main");
  const ready = Boolean(machine && message && point && mode);

  const confirm = async () => {
    if (!message || !mode || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const id = await source.forkThread!({ threadId: thread.id, item, mode, workspace: workspace === "worktree" ? "worktree" : "shared" });
      if (machine?.supportsWorktree) keepWorkspace(key, workspace);
      const before = point?.kind === "message" && message.kind === "user" ? message : undefined;
      onForked(id, { draft: before?.md ?? "", reattach: before?.attachments?.map(file => file.name) ?? [] }, restart && archive);
    } catch (failure) {
      setError(forkFailureText(failure));
      setBusy(false);
    }
  };

  const title = restart ? FORK_COPY.restart : FORK_COPY.fork;
  return (
    <Modal id="fork-sheet" title={title} busy={busy} onClose={onClose} footer={request => (
      <>
        <Button testId="fork-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="fork-confirm" label={title} variant="primary" busy={busy} busyLabel="正在分叉…" disabled={!ready} onClick={() => void confirm()} />
      </>
    )}>
      <div className="fork-source" data-testid="fork-source">
        <b className="truncate">{thread.title}</b>
        {message?.md.trim() && <p>{forkExcerpt(message.md)}</p>}
        {point && (
          <span>
            <small data-testid="fork-kept">{keptTurns(point.kept)}</small>
            <em data-testid="fork-method">{point.kept ? FORK_COPY.excerptChip : FORK_COPY.blankChip}</em>
          </span>
        )}
      </div>
      <p className="fork-line">{FORK_COPY.intro}</p>
      <p className="fork-line">{FORK_COPY.files}</p>
      <p className="fork-line">{FORK_COPY.firstTurn}</p>
      <div className="fork-group">
        <small>运行时与权限模式 · {location.runtime}</small>
        <Choices name="权限模式" options={modes.map(id => ({ id, label: PERMISSION_MODE_META[id].label }))} selected={mode} onSelect={setMode} />
      </div>
      {machine?.supportsWorktree && (
        <div className="fork-group">
          <small>工作区</small>
          <Choices name="工作区" options={(["worktree", "main"] as const).map(id => ({ id, label: WORKSPACE_CHOICE_LABEL[id] }))} selected={workspace} onSelect={setWorkspace} />
          {!pickedWorkspace && fallback.dirty && <p className="fork-line" data-tone="warning" data-testid="fork-worktree-reason">{DIRTY_WORKTREE_REASON}</p>}
        </div>
      )}
      {restart && (
        <button type="button" className="fork-archive" role="checkbox" aria-checked={archive} data-testid="fork-archive" onClick={() => setArchive(!archive)}>
          <span className="fork-archive__box">{archive && <Icon name="check" size={12} />}</span>
          <span><b>{FORK_COPY.archive}</b><small>{FORK_COPY.archiveNote}</small></span>
        </button>
      )}
      {!ready && <ErrorLine>{message && point ? "这台机器现在不能分叉。" : "这条消息不能分叉。"}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
    </Modal>
  );
}

export type ForkHeader = { title: string; chip: string; open?: (() => void) | undefined };

/** Above the composer of a fork: where it came from, and what its draft could not carry until the first message is sent. */
export function ForkLines({ header, reattach }: { header: ForkHeader | undefined; reattach: readonly string[] | undefined }) {
  if (!header && !reattach?.length) return null;
  return (
    <div className="fork-lines">
      {header && (
        <div data-testid="forked-from">
          <span className="truncate">{header.title}</span>
          <small>{header.chip}</small>
          {header.open && <button type="button" data-testid="forked-from-open" onClick={header.open}>查看原消息</button>}
        </div>
      )}
      {!!reattach?.length && <p data-testid="fork-reattach">{FORK_COPY.reattach}：{reattach.join("、")}</p>}
    </div>
  );
}

/** Where the thread came from, at its beginning. */
export function ForkedCard({ item, fork, header }: { item: NoticeItem; fork: Extract<ForkNotice, { code: "thread_forked" }>; header: ForkHeader | undefined }) {
  return (
    <div className="fork-card" data-testid={`fork-card:${item.id}`}>
      <div><b>{header?.title ?? item.title}</b>{header && <small>{header.chip}</small>}</div>
      <p>{FORK_COPY.intact}</p>
      {fork.changesNotCopied && <p data-tone="warning">{FORK_COPY.uncommitted}</p>}
      {header?.open && <Button testId="fork-origin" label="查看原消息" variant="tertiary" compact onClick={header.open} />}
    </div>
  );
}

/** The one choice about an excerpt that may not have arrived. It is bound to the attempt that the machine named. */
export function ForkUncertainCard({ item, settled, onSettle }: {
  item: NoticeItem;
  settled: boolean;
  /** Absent when the machine cannot take the choice now. */
  onSettle: ((choice: "resend" | "without") => Promise<void>) | undefined;
}) {
  const [busy, setBusy] = useState<"resend" | "without">();
  const [error, setError] = useState<string>();
  const settle = async (choice: "resend" | "without") => {
    setBusy(choice);
    setError(undefined);
    try {
      await onSettle!(choice);
    } catch (failure) {
      setError(forkSettleFailureText(failure));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <div className="fork-card" data-tone="warning" data-testid={`fork-uncertain:${item.id}`}>
      <b>{FORK_COPY.uncertain}</b>
      {!settled && onSettle && (["resend", "without"] as const).map(choice => (
        <div key={choice} className="fork-card__choice">
          <Button testId={`fork-${choice}`} label={FORK_COPY[choice]} busy={busy === choice} disabled={busy !== undefined} onClick={() => void settle(choice)} />
          <small>{choice === "resend" ? FORK_COPY.resendNote : FORK_COPY.withoutNote}</small>
        </div>
      ))}
      {error && <ErrorLine>{error}</ErrorLine>}
    </div>
  );
}
