import { signal } from "nsh";
import { ProtocolError, resultCommandId } from "@bosun/protocol";
import type { DraftCommand, DraftRecoveryCopy, DraftSendOutcome } from "./composer-draft-journal";
import type { ComposerDraftStorage } from "./source";
import type { ThreadId } from "./types";

/** One text buffer per thread, shared by both panes of the account's window. */
export function createComposerDrafts(storage: ComposerDraftStorage) {
  const entries = new Map<ThreadId, ReturnType<typeof openDraft>>();
  const retired = new Set<ThreadId>();
  const unsubscribe = storage.subscribe?.((thread, receipt, outcome) => entries.get(thread)?.outcome(receipt, outcome));

  function openDraft(thread: ThreadId) {
    const state = signal<{ text: string; editor?: object }>({ text: "" });
    let revision = 0;
    let writeRevision = 0;
    let writes = Promise.resolve();
    let readRevision = 0;
    let pendingRecovery: { receipt: string; restore(): void } | undefined;
    const waiting = new Set<string>();
    const retrying = new Set<string>();
    const finished = new Set<string>();
    const recoveries = signal<readonly Omit<DraftRecoveryCopy, "text">[]>([]);
    const recoveryIds = () => recoveries().map(({ receipt }) => receipt);
    let recoveryRead = 0;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const isRetired = () => closed || retired.has(thread);
    const requireDraft = () => {
      if (isRetired()) throw new ProtocolError("thread_deleted", "The composer draft was retired");
    };

    function read() {
      if (isRetired() || revision !== 0) return;
      const current = ++readRevision;
      void storage.read(thread).then(text => {
        if (!isRetired() && revision === 0 && current === readRevision && state().text !== text) state.set({ text });
      }).catch(() => {});
    }
    read();

    function refreshRecovery() {
      if (isRetired()) return;
      const current = ++recoveryRead;
      void storage.recoveryCopies?.(thread).then(copies => {
        if (!isRetired() && current === recoveryRead) {
          recoveries.set(copies.filter(({ receipt }) => !waiting.has(receipt) && !finished.has(receipt))
            .map(({ text: _, ...copy }) => copy));
          clearTimeout(expiryTimer);
          const now = Date.now();
          const next = Math.min(...copies.flatMap(({ retryUntil }) => retryUntil !== undefined && retryUntil > now ? [retryUntil] : []));
          if (Number.isFinite(next)) expiryTimer = setTimeout(refreshRecovery, Math.min(next - now, 0x7fffffff));
        }
      }).catch(() => {});
    }
    refreshRecovery();

    function enqueue(write: () => Promise<void> | undefined) {
      writes = writes.catch(() => {}).then(write);
      // A background edit stays available in the editor even if the bridge refuses the write.
      void writes.catch(() => {});
      return writes;
    }

    function persist(text: string, settledReceipt?: string) {
      // Serialize commits and skip writes already superseded while waiting for the bridge.
      const current = ++writeRevision;
      return enqueue(() => {
        if (!isRetired() && current === writeRevision) return storage.write(thread, text, settledReceipt);
      });
    }

    async function flush() {
      for (;;) {
        const pending = writes;
        try { await pending; } catch (error) {
          if (pending === writes) throw error;
        }
        if (pending === writes) return;
      }
    }

    function set(text: string, editor: object, settledReceipt?: string) {
      if (isRetired()) return Promise.resolve();
      pendingRecovery = undefined;
      ++revision;
      if (state().text !== text) state.set({ text, editor });
      return persist(text, settledReceipt);
    }

    return {
      state,
      close() {
        closed = true;
        recoveryRead++;
        clearTimeout(expiryTimer);
      },
      retire() {
        clearTimeout(expiryTimer);
        pendingRecovery = undefined;
        waiting.clear();
        retrying.clear();
        finished.clear();
        recoveries.set([]);
        state.set({ text: "" });
      },
      outcome(receipt: string, outcome: DraftSendOutcome) {
        if (isRetired()) return;
        if (retrying.has(receipt)) return;
        if (outcome !== "indeterminate") recoveries.update(copies => copies.filter(copy => copy.receipt !== receipt));
        if (outcome === "rejected" || outcome === "not_submitted") {
          if (revision === 0) read();
          else if (!waiting.has(receipt) && pendingRecovery?.receipt === receipt) pendingRecovery.restore();
        }
        refreshRecovery();
      },
      recoveryIds,
      chips: (receipt: string) => recoveries().find(copy => copy.receipt === receipt)?.chips,
      nativeAnswer: (receipt: string) => recoveries().find(copy => copy.receipt === receipt)?.nativeAnswer === true,
      refusal: (receipt: string) => recoveries().find(copy => copy.receipt === receipt)?.refusal,
      retiredSender: (receipt: string) => recoveries().find(copy => copy.receipt === receipt)?.retiredSender === true,
      expired: (receipt: string) => {
        const until = recoveries().find(copy => copy.receipt === receipt)?.retryUntil;
        return until !== undefined && until <= Date.now();
      },
      canRetry(receipt: string) {
        return (recoveries().find(copy => copy.receipt === receipt)?.retryUntil ?? 0) > Date.now();
      },
      async recoveryText(receipt: string) {
        if (!recoveryIds().includes(receipt)) return undefined;
        const copies = await storage.recoveryCopies?.(thread);
        if (!recoveryIds().includes(receipt) || waiting.has(receipt) || finished.has(receipt)) return undefined;
        return copies?.find(copy => copy.receipt === receipt)?.text;
      },
      async retry(receipt: string, action: () => Promise<void>) {
        requireDraft();
        if (retrying.has(receipt)) return;
        const before = revision;
        retrying.add(receipt);
        try { await action(); }
        finally {
          retrying.delete(receipt);
          refreshRecovery();
          if (before === revision && state().text === "" && !isRetired()) {
            const text = await storage.read(thread).catch(() => "");
            if (text && before === revision && !isRetired()) state.set({ text });
          }
        }
      },
      canDismiss: () => !!storage.dismiss,
      async dismiss(receipt: string) {
        if (!storage.dismiss || !recoveryIds().includes(receipt) || retrying.has(receipt)) return;
        await enqueue(() => storage.dismiss?.(thread, receipt));
        if (pendingRecovery?.receipt === receipt) pendingRecovery = undefined;
        refreshRecovery();
      },
      set,
      take(editor: object) {
        requireDraft();
        const previous = state().text;
        const taken = ++revision;
        pendingRecovery = undefined;
        state.set({ text: "", editor });
        let staged: DraftCommand | undefined;
        let receipt: string | undefined;
        let finishing: Promise<void> | undefined;
        const settle = async (text: string) => {
          if (isRetired()) return;
          const ownsDraft = taken === revision;
          if (receipt) {
            waiting.delete(receipt);
            if (ownsDraft || !text) {
              finished.add(receipt);
              recoveries.update(copies => copies.filter(copy => copy.receipt !== receipt));
            }
          }
          if (ownsDraft) {
            pendingRecovery = undefined;
            if (text) void set(text, editor, receipt);
            else void persist("", receipt);
          }
          try {
            await flush();
            if (!isRetired() && staged && storage.forget && (ownsDraft || !text)) {
              await storage.forget(staged);
              if (receipt) finished.delete(receipt);
            }
            refreshRecovery();
          } catch { /* Keep the local outcome while the receipt is still on disk. */ }
        };
        const finish = (text: string) => finishing ??= settle(text);
        return {
          async prepare(command: DraftCommand) {
            requireDraft();
            const stage = storage.stage?.bind(storage);
            if (!stage) {
              await flush();
              requireDraft();
              return;
            }
            const preceding = writes;
            await enqueue(async () => {
              const ownsDraft = taken === revision;
              // A newer edit must already be durable before we archive this attempt beside it.
              if (!ownsDraft) await preceding;
              requireDraft();
              await stage(thread, previous, command, ownsDraft ? "editable" : "recovery", receipt);
            });
            requireDraft();
            const superseded = staged;
            if (receipt) waiting.delete(receipt);
            staged = command;
            receipt = resultCommandId(command);
            waiting.add(receipt);
            if (taken === revision) {
              pendingRecovery = {
                receipt,
                restore() {
                  if (taken === revision && state().text === "") void finish(previous);
                },
              };
            }
            // A newer edit can also arrive while the checkpoint is being written.
            await flush();
            requireDraft();
            if (superseded) await storage.forget?.(superseded).catch(() => {});
          },
          staged: () => staged !== undefined,
          unconfirmed() {
            if (receipt) waiting.delete(receipt);
            refreshRecovery();
          },
          accepted: () => finish(""),
          rejected: () => finish(previous),
        };
      },
      /** Stages an out-of-band retry (e.g. failed message row retry after the user edited/cleared
       * the live composer) directly into recovery storage without reading or mutating `state()`. */
      stageDetached(text: string) {
        requireDraft();
        let staged: DraftCommand | undefined;
        let receipt: string | undefined;
        let finishing: Promise<void> | undefined;
        const settle = async (keepRecovery: boolean) => {
          if (isRetired()) return;
          const targetReceipt = receipt;
          const targetCommand = staged;
          if (targetReceipt) {
            waiting.delete(targetReceipt);
            if (!keepRecovery) {
              finished.add(targetReceipt);
              recoveries.update(copies => copies.filter(copy => copy.receipt !== targetReceipt));
            }
          }
          try {
            if (!isRetired() && targetReceipt && !keepRecovery) {
              if (storage.dismiss) {
                await enqueue(() => {
                  if (!isRetired()) return storage.dismiss?.(thread, targetReceipt);
                });
              } else {
                await flush();
                if (!isRetired() && targetCommand && storage.forget) {
                  await storage.forget(targetCommand);
                }
              }
              finished.delete(targetReceipt);
            } else {
              await flush();
            }
            refreshRecovery();
          } catch { /* Keep the local outcome while the receipt is still on disk. */ }
        };
        const finish = (keepRecovery: boolean) => finishing ??= settle(keepRecovery);
        return {
          async prepare(command: DraftCommand) {
            requireDraft();
            const stage = storage.stage?.bind(storage);
            if (!stage) {
              await flush();
              requireDraft();
              return;
            }
            const preceding = writes;
            await enqueue(async () => {
              // Any pending edit to the live composer draft must be durable before archiving this retry beside it.
              await preceding;
              requireDraft();
              await stage(thread, text, command, "recovery", receipt);
            });
            requireDraft();
            const superseded = staged;
            if (receipt) waiting.delete(receipt);
            staged = command;
            receipt = resultCommandId(command);
            waiting.add(receipt);
            await flush();
            requireDraft();
            if (superseded) await storage.forget?.(superseded).catch(() => {});
          },
          staged: () => staged !== undefined,
          unconfirmed() {
            if (receipt) waiting.delete(receipt);
            refreshRecovery();
          },
          accepted: () => finish(false),
          rejected: (keepRecovery = false) => finish(keepRecovery),
        };
      },
    };
  }

  return {
    dispose() {
      unsubscribe?.();
      for (const draft of entries.values()) draft.close();
    },
    get: (thread: ThreadId) => entries.get(thread),
    retire(thread: ThreadId) {
      retired.add(thread);
      const draft = entries.get(thread);
      entries.delete(thread);
      draft?.retire();
    },
    open(thread: ThreadId) {
      if (retired.has(thread) || thread.startsWith("local:first-message:")) return;
      if (!entries.has(thread)) entries.set(thread, openDraft(thread));
    },
  };
}
