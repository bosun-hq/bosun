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
  const busy = signal<WorkspaceChipAction | null>(null);
  const message = signal<{ text: string; tone: "info" | "danger" } | null>(null);
  const confirming = signal<WorkspaceConfirm | null>(null);
  /** An accepted clean or discard waiting for the republished item. */
  const waiting = signal<{ action: "clean_now" | "discard"; before: WorkspaceView; settled: boolean } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));

  effect(() => {
    const pending = waiting();
    if (!pending) return;
    const after = target()?.item;
    const explain = pending.action === "discard" ? explainAfterDiscard : explainAfterClean;
    const text = explain(pending.before, after, pending.settled);
    if (text === null) return;
    untracked(() => {
      clearTimeout(timer);
      waiting.set(null);
      message.set({ text, tone: "info" });
    });
  });

  const available = () => !!store.source.commandActions?.workspaceAction;

  /** Sends one action. 立即清理 and 丢弃 run only from their confirmation (`confirmed`). */
  const run = async (action: WorkspaceChipAction, discardBind?: string) => {
    const current = target();
    const send = store.source.commandActions?.workspaceAction;
    if (!current?.item || !send || busy()) return;
    const before = current.item;
    busy.set(action);
    message.set(null);
    try {
      await send.call(store.source.commandActions, current.machineId, actionBody(action, before.id, discardBind));
      if (action === "pin" || action === "unpin") message.set({ text: explainAfterPin(action), tone: "info" });
      else {
        waiting.set({ action, before, settled: false });
        clearTimeout(timer);
        timer = setTimeout(() => waiting.update(now => now && { ...now, settled: true }), REPUBLISH_WAIT_MS);
      }
    } catch (error) {
      message.set({ text: actionRejection(action, error, target()?.item ?? before), tone: "danger" });
    } finally {
      busy.set(null);
    }
  };

  /** 立即清理 and 丢弃… open their confirmation; 固定 and 取消固定 are sent at once. */
  const press = (action: WorkspaceChipAction) => {
    const item = target()?.item;
    if (!item) return;
    if (action === "clean_now") confirming.set({ action });
    else if (action === "discard") {
      if (item.discardBind === undefined) return;
      confirming.set({ action, bind: item.discardBind, head: item.head.slice(0, 7), modified: item.statusSummary.modified,
        untracked: item.statusSummary.untracked, expiresAt: item.discardExpiresAt, expired: false });
    } else void run(action);
  };

  /** Sends what the confirmation was opened for; an expired discard bind sends nothing (the dialog says 等待机器刷新). */
  const confirm = (now = Date.now()) => {
    const open = confirming();
    if (!open || (open.action === "discard" && open.expiresAt <= now)) return;
    confirming.set(null);
    void run(open.action, open.action === "discard" ? open.bind : undefined);
  };

  return {
    available, busy, message, confirming, press, confirm,
    /** Still waiting to read what an accepted clean did. */
    checking: () => waiting() !== null,
    cancel: () => confirming.set(null),
    dismiss: () => message.set(null),
  };
}
export type WorkspaceActions = ReturnType<typeof createWorkspaceActions>;
