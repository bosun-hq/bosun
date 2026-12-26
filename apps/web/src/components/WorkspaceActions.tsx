import React, { useEffect, useRef, useState } from "react";
import {
  actionBody, actionRejection, CLEAN_CONFIRM, discardConfirmText, discardValidity, explainAfterClean, explainAfterDiscard, explainAfterPin,
  type BosunDataSource, type MachineId, type ThreadSummary, type WorkspaceChipAction, type WorkspaceDiscard,
} from "@bosun/client-core";
import { Button, Modal } from "./kit.tsx";

/** How long the machine may take to report the working tree again before an unchanged one is read as the answer. */
const REPORT_WAIT_MS = 8_000;

type Item = NonNullable<ThreadSummary["workspace"]>;
type Confirming = { action: "clean_now" } | { action: "discard"; discard: WorkspaceDiscard };
export type WorkspaceActions = ReturnType<typeof useWorkspaceActions>;

/**
 * Pins, cleans and discards a working tree. An accepted 立即清理 can remove nothing, because its machine checks again, so what happened is
 * read from what the machine reports afterwards.
 */
export function useWorkspaceActions(source: BosunDataSource, machineId: MachineId | undefined, item: Item | undefined) {
  const [busy, setBusy] = useState<WorkspaceChipAction>();
  const [message, setMessage] = useState<{ text: string; failed: boolean }>();
  const [confirming, setConfirming] = useState<Confirming>();
  const [waiting, setWaiting] = useState<{ action: "clean_now" | "discard"; before: Item; settled: boolean }>();
  const key = item && machineId && `${machineId}/${item.id}`;
  const shown = useRef(key);
  shown.current = key;

  useEffect(() => () => {
    setBusy(undefined);
    setMessage(undefined);
    setConfirming(undefined);
    setWaiting(undefined);
  }, [key]);

  useEffect(() => {
    if (!waiting) return;
    const text = (waiting.action === "discard" ? explainAfterDiscard : explainAfterClean)(waiting.before, item, waiting.settled);
    if (text !== null) {
      setWaiting(undefined);
      setMessage({ text, failed: false });
      return;
    }
    const timer = setTimeout(() => setWaiting({ ...waiting, settled: true }), REPORT_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waiting, item]);

  const run = async (action: WorkspaceChipAction, bind?: string) => {
    if (!item || !machineId || !source.machineTools || busy) return;
    setBusy(action);
    setMessage(undefined);
    try {
      await source.machineTools.workspaceAction(machineId, actionBody(action, item.id, bind));
      if (shown.current !== key) return;
      if (action === "pin" || action === "unpin") setMessage({ text: explainAfterPin(action), failed: false });
      else setWaiting({ action, before: item, settled: false });
    } catch (error) {
      if (shown.current === key) setMessage({ text: actionRejection(action, error, item), failed: true });
    } finally {
      if (shown.current === key) setBusy(undefined);
    }
  };

  return {
    available: source.machineTools !== undefined,
    busy,
    checking: waiting !== undefined,
    message,
    confirming,
    cancel: () => setConfirming(undefined),
    /** 立即清理 and 丢弃… ask first. */
    press: (action: WorkspaceChipAction) => {
      if (!item) return;
      if (action === "clean_now") setConfirming({ action });
      else if (action !== "discard") void run(action);
      else if (item.discardBind !== undefined) {
        setConfirming({ action, discard: {
          bind: item.discardBind, head: item.head.slice(0, 7), modified: item.statusSummary.modified, untracked: item.statusSummary.untracked,
          expiresAt: item.discardExpiresAt, expired: false,
        } });
      }
    },
    confirm: () => {
      if (!confirming) return;
      setConfirming(undefined);
      void run(confirming.action, confirming.action === "discard" ? confirming.discard.bind : undefined);
    },
  };
}

/** What became of the last action. */
export function WorkspaceMessage({ actions, testId }: { actions: WorkspaceActions; testId: string }) {
  if (actions.checking) return <p className="ws-message">正在确认结果…</p>;
  return actions.message ? <p className="ws-message" data-failed={actions.message.failed || undefined} data-testid={testId}>{actions.message.text}</p> : null;
}

export function WorkspaceConfirm({ actions }: { actions: WorkspaceActions }) {
  const { confirming, cancel, confirm } = actions;
  if (!confirming) return null;
  if (confirming.action === "discard") return <DiscardDialog discard={confirming.discard} onCancel={cancel} onConfirm={confirm} />;
  return (
    <Modal id="workspace-clean-confirm" title="立即清理工作树？" onClose={cancel}
      footer={request => <>
        <Button testId="workspace-clean-cancel" label="取消" variant="tertiary" onClick={request} />
        <Button testId="workspace-clean-confirm-button" label="立即清理" variant="danger-soft" onClick={confirm} />
      </>}>
      <p>{CLEAN_CONFIRM}</p>
    </Modal>
  );
}

/** The machine takes a discard only while the changes are the ones shown here. */
function DiscardDialog({ discard, onCancel, onConfirm }: { discard: WorkspaceDiscard; onCancel: () => void; onConfirm: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const validity = discardValidity(discard.expiresAt, now);
  return (
    <Modal id="workspace-discard-confirm" title="丢弃工作树的改动？" onClose={onCancel}
      footer={request => <>
        <Button testId="workspace-discard-cancel" label="取消" variant="tertiary" onClick={request} />
        <Button testId="workspace-discard-confirm-button" label={validity.expired ? "等待机器刷新" : "丢弃"} variant="danger-soft" disabled={validity.expired} onClick={onConfirm} />
      </>}>
      <p>{discardConfirmText(discard)}</p>
      <p className="ws-message" data-testid="workspace-discard-validity">{validity.text}</p>
    </Modal>
  );
}
