// Native history consent (Settings → 从 T3 导入): whether this Mac's own bosund may read the Claude Code and Codex sessions that
// already sit on this Mac and publish them as read-only threads. The choice is machine-local and explicit (the daemon never turns
// it on by itself) and travels over the same-UID local control the desktop shell exposes (`localPair.getNativeHistoryConsent` /
// `setNativeHistoryConsent`), never the relay and never an account command. No UI imports: `bun test` covers it
// (tests/client-native-history/).

/** What the daemon answers: the enrollment it belongs to and whether native history is on. */
export type NativeHistoryStatus = { account: string; device: string; enabled: boolean };

/**
 * The desktop's port. `read` asks the paired daemon on this Mac; `set` applies a choice to the enrollment the last read returned
 * (`device`), so a daemon that was re-enrolled in between refuses it instead of changing the wrong one. Either rejects when no
 * paired daemon on this Mac answers.
 */
export interface NativeHistoryPort {
  read(): Promise<NativeHistoryStatus>;
  set(device: string, enabled: boolean): Promise<NativeHistoryStatus>;
}

export type NativeHistoryState =
  /** No paired daemon answers on this Mac (or this client has no such port): the control is not drawn. */
  | { kind: "unavailable" }
  | { kind: "loading" }
  | { kind: "ready"; enabled: boolean; device: string; busy: boolean;
    /** The last change did not go through. */
    failed: boolean;
    /** The daemon did not answer the read that followed a failed change: `enabled` is the last value known, it cannot be changed,
     * and the controller keeps asking until the daemon answers again. */
    stale: boolean };

export interface NativeHistoryConsent {
  state(): NativeHistoryState;
  /** Called after every change of `state()`; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Reads the daemon again. */
  refresh(): Promise<void>;
  /** Applies a choice. Does nothing while loading, unavailable, stale or already busy. */
  set(enabled: boolean): Promise<void>;
  /** Stops asking a daemon that did not answer. */
  dispose(): void;
}

/** `retryMs`: how long a stale value waits before the daemon is asked again. */
export function nativeHistoryConsent(port: NativeHistoryPort, retryMs = 5_000): NativeHistoryConsent {
  let state: NativeHistoryState = { kind: "loading" };
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const change = (next: NativeHistoryState) => { if (disposed) return; state = next; for (const listener of [...listeners]) listener(); };
  const ready = (status: NativeHistoryStatus, failed = false): NativeHistoryState =>
    ({ kind: "ready", enabled: status.enabled, device: status.device, busy: false, failed, stale: false });
  const stale = () => {
    if (state.kind !== "ready") return;
    change({ ...state, busy: false, failed: true, stale: true });
    if (!disposed) timer = setTimeout(() => { timer = undefined; void refresh(); }, retryMs);
  };
  let reading: Promise<void> | undefined;
  const refresh = () => reading ??= port.read().then(status => change(ready(status)), () => {
    // A value that was shown stays shown (and is asked for again); only a daemon that never answered is not drawn.
    if (state.kind === "ready" && state.stale) stale(); else change({ kind: "unavailable" });
  }).finally(() => { reading = undefined; });
  return {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh,
    async set(enabled) {
      const current = state;
      if (current.kind !== "ready" || current.busy || current.stale) return;
      change({ ...current, busy: true, failed: false });
      try {
        change(ready(await port.set(current.device, enabled)));
      } catch {
        // A timed-out or refused change has an unknown outcome: show what the daemon says now, and say the change failed.
        try { change(ready(await port.read(), true)); } catch { stale(); }
      }
    },
    dispose() { disposed = true; if (timer !== undefined) clearTimeout(timer); timer = undefined; },
  };
}
