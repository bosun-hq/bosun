// Running a workspace chip's actions through the existing `workspace_action` command, for the desktop chip, the phone's
// 工作区 sheet and the settings list. 立即清理 and 丢弃 ask first; after an `accepted` answer the item is read again to say what
// happened, because an accepted clean can remove nothing (the owner only republishes the item as kept).
import { cleanup, effect, signal, untracked } from "nsh";
import type { WorkspaceView } from "@bosun/protocol";
import {
  actionBody, actionRejection, explainAfterClean, explainAfterDiscard, explainAfterPin, type WorkspaceChipAction, type WorkspaceDiscard,
} from "../data/workspace-chip";
import type { Store } from "../store";

/** How long a republished item is waited for before an unchanged one is read as the answer. */
export const REPUBLISH_WAIT_MS = 8_000;

/** The open confirmation. A discard keeps what it was opened for: the bind it signs and what it shows. */
export type WorkspaceConfirm = { action: "clean_now" } | ({ action: "discard" } & WorkspaceDiscard);

export function createWorkspaceActions(store: Store, target: () => { machineId: string; item: WorkspaceView | undefined } | null) {
  const targetKey = () => {
    const current = target();
    return current?.item ? `${current.machineId}\0${current.item.id}` : null;
  };
  const busyState = signal<{ key: string; action: WorkspaceChipAction } | null>(null);
  const messageState = signal<{ key: string; text: string; tone: "info" | "danger" } | null>(null);
  const confirmState = signal<{ key: string; open: WorkspaceConfirm } | null>(null);
  /** An accepted clean or discard waiting for the republished item. */
  const waiting = signal<{ key: string; action: "clean_now" | "discard"; before: WorkspaceView; settled: boolean } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));

  // Switching to another thread or workspace drops stale confirmations, messages and clean waits.
  let seenKey = targetKey();
  effect(() => {
    const key = targetKey();
    if (key === seenKey) return;
    seenKey = key;
    untracked(() => {
      clearTimeout(timer);
      confirmState.set(null);
      waiting.set(null);
      messageState.set(null);
    });
  });

  effect(() => {
    const pending = waiting();
    if (!pending || targetKey() !== pending.key) return;
    const after = target()?.item;
    if (after && after.id !== pending.before.id) return;
    const explain = pending.action === "discard" ? explainAfterDiscard : explainAfterClean;
    const text = explain(pending.before, after, pending.settled);
    if (text === null) return;
    untracked(() => {
      clearTimeout(timer);
      waiting.set(null);
      messageState.set({ key: pending.key, text, tone: "info" });
    });
  });

  const available = () => !!store.source.commandActions?.workspaceAction;
  const busy = (): WorkspaceChipAction | null => {
    const current = busyState();
    return current && current.key === targetKey() ? current.action : null;
  };
  const message = (): { text: string; tone: "info" | "danger" } | null => {
    const current = messageState();
    return current && current.key === targetKey() ? { text: current.text, tone: current.tone } : null;
  };
  const confirming = (): WorkspaceConfirm | null => {
    const current = confirmState();
    return current && current.key === targetKey() ? current.open : null;
  };

  /** Sends one action. 立即清理 and 丢弃 run only from their confirmation (`confirmed`). */
  const run = async (action: WorkspaceChipAction, discardBind?: string, expectedKey?: string) => {
    const current = target();
    const key = current?.item ? `${current.machineId}\0${current.item.id}` : null;
    const send = store.source.commandActions?.workspaceAction;
    if (!current?.item || !key || (expectedKey && key !== expectedKey) || !send || busyState()?.key === key) return;
    const before = current.item;
    busyState.set({ key, action });
    messageState.set(null);
    try {
      await send.call(store.source.commandActions, current.machineId, actionBody(action, before.id, discardBind));
      if (targetKey() !== key) return;
      if (action === "pin" || action === "unpin") messageState.set({ key, text: explainAfterPin(action), tone: "info" });
      else {
        waiting.set({ key, action, before, settled: false });
        clearTimeout(timer);
        timer = setTimeout(() => waiting.update(now => now && now.key === key ? { ...now, settled: true } : now), REPUBLISH_WAIT_MS);
      }
    } catch (error) {
      if (targetKey() === key) {
        messageState.set({ key, text: actionRejection(action, error, target()?.item ?? before), tone: "danger" });
      }
    } finally {
      busyState.update(now => now?.key === key ? null : now);
    }
  };

  /** 立即清理 and 丢弃… open their confirmation; 固定 and 取消固定 are sent at once. */
  const press = (action: WorkspaceChipAction) => {
    const current = target();
    const item = current?.item;
    if (!current || !item) return;
    const key = `${current.machineId}\0${item.id}`;
    if (action === "clean_now") confirmState.set({ key, open: { action } });
    else if (action === "discard") {
      if (item.discardBind === undefined) return;
      confirmState.set({
        key,
        open: {
          action, bind: item.discardBind, head: item.head.slice(0, 7), modified: item.statusSummary.modified,
          untracked: item.statusSummary.untracked, expiresAt: item.discardExpiresAt, expired: false,
        },
      });
    } else void run(action, undefined, key);
  };

  /** Sends what the confirmation was opened for; an expired discard bind sends nothing (the dialog says 等待机器刷新). */
  const confirm = (now = Date.now()) => {
    const entry = confirmState();
    if (!entry || entry.key !== targetKey() || (entry.open.action === "discard" && entry.open.expiresAt <= now)) return;
    confirmState.set(null);
    void run(entry.open.action, entry.open.action === "discard" ? entry.open.bind : undefined, entry.key);
  };

  return {
    available, busy, message, confirming, press, confirm,
    /** Still waiting to read what an accepted clean did. */
    checking: () => { const pending = waiting(); return !!pending && pending.key === targetKey(); },
    cancel: () => confirmState.set(null),
    dismiss: () => messageState.set(null),
  };
}
export type WorkspaceActions = ReturnType<typeof createWorkspaceActions>;
