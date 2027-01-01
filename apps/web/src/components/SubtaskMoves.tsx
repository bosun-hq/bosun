import React, { useEffect, useRef, useState } from "react";
import {
  carryBlocked,
  carryStatements,
  excerptSize,
  giveUpCommand,
  giveUpLines,
  leavesMachine,
  moveNotes,
  previewCommand,
  reassignCommand,
  reassignLines,
  sharedReassignRows,
  type BosunDataSource,
  type ReassignOffer,
  type ReassignRow,
  type SubtaskItem,
} from "@bosun/client-core";
import { ActionButton, Bullets, Button, Modal, Waiting } from "./kit.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/limits.css";

/** Moving a subtask to another machine or agent, and giving up an attempt whose machine is gone. */

type Preview = NonNullable<Awaited<ReturnType<NonNullable<BosunDataSource["moveSubtask"]>>>>;
type Offered = { task: SubtaskItem; offer: ReassignOffer };

const failureText = (error: unknown) => (error instanceof Error && error.message ? error.message : "没有发出，请重试。");

/** The attempts that were moved with their context from here, so that a card can say that nothing confirmed it yet. */
const CARRIED_KEY = "bosun.carried-attempts";
const carriedKey = (task: SubtaskItem, from: string) => `${task.parentThreadId}|${task.id}|${from}`;

function readCarried(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(CARRIED_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter(key => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function rememberCarried(task: SubtaskItem) {
  try {
    localStorage.setItem(CARRIED_KEY, JSON.stringify([...readCarried(), carriedKey(task, task.attemptId!)].slice(-200)));
  } catch {
    // Without storage the card says nothing until the new thread does.
  }
}

/** The machine that decides about the subtasks of a thread, while it can be asked. */
function decidingMachine(source: BosunDataSource, task: SubtaskItem | undefined) {
  const location = task && source.threads().find(thread => thread.id === task.parentThreadId)?.location;
  const machine = location && !location.machineRemoved ? source.machines().find(({ id }) => id === location.machineId) : undefined;
  const ready = source.moveSubtask && source.connection() === "connected" && machine?.online && !machine.presenceUnknown && machine.supportsPauseActions;
  return { id: location?.machineId ?? "", ready: Boolean(ready) };
}

/** Opens the dialog that moves `tasks`. `failed` holds, by task, why one was not moved. */
export function useReassign(source: BosunDataSource, tasks: readonly SubtaskItem[]) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<Readonly<Record<string, string>>>({});
  const { id: writer, ready } = decidingMachine(source, tasks[0]);
  const offered: Offered[] = ready ? tasks.flatMap(task => (task.moves?.reassign ? [{ task, offer: task.moves.reassign }] : [])) : [];
  return {
    offered: offered.length > 0,
    failed,
    open: () => { setFailed({}); setOpen(true); },
    dialog: open && offered.length > 0 && (
      <ReassignDialog source={source} writer={writer} offered={offered} onClose={() => setOpen(false)} onDone={errors => { setFailed(errors); setOpen(false); }} />
    ),
  };
}

function Destination({ row, picked, onPick }: { row: ReassignRow; picked: boolean; onPick: () => void }) {
  return (
    <button type="button" className="move-row" data-testid={`reassign-row:${row.key}`} disabled={!row.move} aria-pressed={picked} onClick={onPick}>
      <span>{row.machine} · {row.runtime}{row.move && !row.online ? " · 离线" : ""}</span>
      <small>{row.disabled ?? `项目 ${row.project || "未命名项目"}`}</small>
    </button>
  );
}

/** The whole excerpt. `onEnd` runs once its end was on the screen. */
function ExcerptText({ text, onEnd }: { text: string; onEnd?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const check = () => {
    const view = box.current;
    if (view && view.scrollTop + view.clientHeight >= view.scrollHeight - 8) onEnd?.();
  };
  useEffect(check, [text]);
  return <div ref={box} className="move-excerpt" data-testid="reassign-excerpt" tabIndex={0} role="region" aria-label="子会话摘要" onScroll={check}>{text}</div>;
}

function ReassignDialog({ source, writer, offered, onClose, onDone }: {
  source: BosunDataSource;
  /** The machine of the parent thread. */
  writer: string;
  offered: readonly Offered[];
  onClose: () => void;
  onDone: (failed: Record<string, string>) => void;
}) {
  const [key, setKey] = useState<string>();
  const [carry, setCarry] = useState(false);
  const [previews, setPreviews] = useState<ReadonlyMap<string, Preview>>(new Map());
  const [unread, setUnread] = useState<string>();
  const [shown, setShown] = useState(false);
  const [readToEnd, setReadToEnd] = useState(false);
  const [busy, setBusy] = useState(false);

  const machines = source.machines();
  const offers = offered.map(({ offer }) => offer);
  const group = offered.length > 1;
  const rows = sharedReassignRows(offers, machinesInUse(source), writer);
  const row = rows.find(other => other.key === key && other.move);
  const blocked = row && carryBlocked(offers, row, machines);
  const carries = carry && row !== undefined && !blocked;
  const across = row !== undefined && leavesMachine(offers, row);
  const preview = previews.get(attemptKey(offered[0]!.task));
  const ready = row !== undefined && (!carry || (carries && offered.every(({ task }) => previews.has(attemptKey(task))) && (!across || readToEnd)));

  const fetchPreviews = async () => {
    setUnread(undefined);
    for (const { task } of offered) {
      if (previews.has(attemptKey(task))) continue;
      try {
        const answer = await source.moveSubtask!(previewCommand(task));
        if (!answer) throw new Error("没有读到摘要，请重试。");
        setPreviews(prev => new Map(prev).set(attemptKey(task), answer));
      } catch (error) {
        setUnread(failureText(error));
        return;
      }
    }
  };
  const pick = (next: string) => { setKey(next); setCarry(false); setReadToEnd(false); };
  const toggle = () => {
    setCarry(!carry);
    setReadToEnd(false);
    if (!carry) void fetchPreviews();
  };

  const confirm = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const failed: Record<string, string> = {};
    await Promise.all(offered.map(async ({ task, offer }) => {
      try {
        const { move } = sharedReassignRows([offer], machines, writer).find(other => other.key === row.key)!;
        await source.moveSubtask!(reassignCommand(task, offer, move!, carries ? previews.get(attemptKey(task)) : undefined));
        if (carries) rememberCarried(task);
      } catch (error) {
        failed[task.id] = failureText(error);
      }
    }));
    onDone(failed);
  };

  return (
    <Modal id="reassign-dialog" title={group ? `改派 ${offered.length} 个子任务` : "改派这个子任务？"} onClose={onClose} busy={busy}
      footer={request => <>
        <Button testId="reassign-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="reassign-confirm" label="改派" busyLabel="正在改派…" variant="primary" busy={busy} disabled={!ready} onClick={() => confirm()} />
      </>}>
      <div className="move-rows" data-testid="reassign-rows">
        {rows.map(other => <Destination key={other.key} row={other} picked={other.key === row?.key} onPick={() => pick(other.key)} />)}
      </div>
      {row && (
        <ActionButton type="button" role="switch" className="move-carry" data-testid="reassign-carry" aria-checked={carries} disabled={blocked !== undefined || busy} onClick={toggle}>
          <span className="move-carry__track" aria-hidden="true" />
          <span>带上子会话摘要和已改文件清单<small>{blocked ?? "文件内容不会复制。"}</small></span>
        </ActionButton>
      )}
      {carries && (
        <div className="move-carried">
          {carryStatements(offers, row).map(line => <p key={line} className="move-warning">{line}</p>)}
          {unread !== undefined || (!group && !preview) ? (
            <div className="move-unread">
              <span data-testid="reassign-excerpt-status" role="status">{unread ?? <Waiting>正在读取摘要…</Waiting>}</span>
              {unread !== undefined && <Button testId="reassign-excerpt-retry" label="重试" variant="tertiary" compact onClick={() => fetchPreviews()} />}
            </div>
          ) : !group && preview && (
            <>
              <small data-testid="reassign-excerpt-size">{excerptSize(preview)}</small>
              {!across && <div><Button testId="reassign-view" label={shown ? "收起摘要" : "查看摘要"} variant="tertiary" compact onClick={() => setShown(!shown)} /></div>}
              {(across || shown) && <ExcerptText text={preview.text} onEnd={() => setReadToEnd(true)} />}
              {across && !readToEnd && <small data-testid="reassign-scroll-note">看到摘要末尾后才能确认。</small>}
            </>
          )}
        </div>
      )}
      {row && (
        <div data-testid="reassign-confirmation">
          <Bullets lines={reassignLines(offers[0]!, row, carries, offered.some(({ task }) => task.moves?.deliveryUnconfirmed))} />
        </div>
      )}
    </Modal>
  );
}

const attemptKey = (task: SubtaskItem) => `${task.id}|${task.attemptId}`;

/** What became of the earlier attempts of a subtask, and the way out when one cannot end. */
export function SubtaskMoveNotes({ task, source, withReassign = false }: { task: SubtaskItem; source: BosunDataSource; withReassign?: boolean }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const reassign = useReassign(source, withReassign ? [task] : []);
  if (!task.moves) return null;

  const machine = decidingMachine(source, task);
  const nameOf = (id: string) => source.machines().find(other => other.id === id)?.name;
  const child = task.childThreadId ? source.thread(task.childThreadId) : undefined;
  const notice = child?.items.find(item => item.kind === "notice" && item.id === `ntc_task_handoff_${task.attemptId}`);
  const { supersedes, giveUp } = task.moves;
  const { warning, lines } = moveNotes(task, {
    writer: machine.id, nameOf, carried: supersedes !== undefined && readCarried().includes(carriedKey(task, supersedes)),
    notice: notice?.kind === "notice" ? notice.title : undefined,
  });
  const offersGiveUp = machine.ready && giveUp !== undefined;
  const failed = error ?? reassign.failed[task.id];
  if (!warning && lines.length === 0 && !offersGiveUp && !reassign.offered && !failed) return null;

  const abandon = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await source.moveSubtask!(giveUpCommand(task, giveUp!.target));
    } catch (reason) {
      setError(failureText(reason));
    }
    setBusy(false);
    setAsking(false);
  };

  return (
    <div className="move-notes" data-testid={`move-notes:${task.id}`}>
      {warning && <p className="limit-note">{warning}</p>}
      {lines.map(line => <p key={line} className="move-line">{line}</p>)}
      {(reassign.offered || offersGiveUp) && (
        <div className="move-notes__actions">
          {reassign.offered && <Button testId={`paused-reassign:${task.id}`} label="改派" compact onClick={reassign.open} />}
          {offersGiveUp && <Button testId={`paused-give-up:${task.id}`} label="放弃原尝试" compact onClick={() => setAsking(true)} />}
        </div>
      )}
      {failed && <p className="limit-error" role="alert" data-testid={`paused-note:${task.id}`}>{failed}</p>}
      {reassign.dialog}
      {asking && offersGiveUp && (
        <Modal id="give-up-dialog" title="放弃原尝试？" onClose={() => setAsking(false)} busy={busy}
          footer={request => <>
            <Button testId="give-up-cancel" label="取消" variant="primary" disabled={busy} onClick={request} />
            <Button testId="give-up-confirm" label="放弃原尝试" busyLabel="正在放弃…" busy={busy} onClick={() => abandon()} />
          </>}>
          <Bullets lines={giveUpLines(nameOf(giveUp.target) ?? "另一台机器")} />
        </Modal>
      )}
    </div>
  );
}

