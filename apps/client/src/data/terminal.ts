// Client-side model of the thread-window terminal (#342). Pure logic: no UI, no `nsh` imports.
//
// Terminal bytes are streamed to a renderer sink and never stored here. The model keeps only
// ids, titles, states, byte cursors and lengths. Nothing in this file logs terminal content.
import { isTerminalHandle, ProtocolError, TERMINAL_FRAME_BYTES, type TerminalError, type TerminalExit } from "@bosun/protocol";
import type { Project } from "./projects";
import type { ConnectionState, Machine, MachineId, ThreadId, ThreadSummary } from "./types";

// ---------------------------------------------------------------------------------------------
// Adapter to the signed terminal transport (§5.12).
//
// Assumed contract of a TerminalHandle:
// - `transport.open` creates a new terminal (a signed `terminal_open {cols, rows}`) and starts
//   attaching to it. It never throws for network problems; it reports them through events.
// - `onState("live")` fires after every successful open or attach result. `onState("lost")`
//   fires on transport loss, detach by the writer or a matching `direct_unavailable`.
// - `attach(after)` is a fresh signed `terminal_open {after}` for the same terminal. It
//   supersedes any earlier attachment and replays the writer's scrollback from byte `after`.
// - Output offsets are byte offsets from zero. A replay gap is reported through `onGap`.
// - The adapter owns signing, sealing, envelope ids, per-attachment sequence numbers and the
//   reserved terminal id. The model never sees them.
// - The adapter never resends input by itself after a transport loss.
// ---------------------------------------------------------------------------------------------

export type Unsubscribe = () => void;

export type TerminalOpenRequest = {
  threadId: ThreadId;
  machineId: MachineId;
  /** The writer's `terminalInstance` copied from its discovery inventory. */
  instance: string;
  cols: number;
  rows: number;
};

export type TerminalLinkState = "attaching" | "probing" | "live" | "lost";

export type TerminalErrorCode = TerminalError | "relay_upgrade_required" | "relay_origin_mismatch";

/** The writer's refusals that another try cannot change: it answers `busy` when it wants one (§5.12). */
const REFUSALS: ReadonlySet<TerminalErrorCode> = new Set([
  "denied", "stale", "terminal_denied", "terminal_disabled", "terminal_unpinned", "unknown_project", "project_removed",
]);
export type { TerminalExit };
export type TerminalExitReason = TerminalExit["reason"];

export interface TerminalHandle {
  attach(after: number): void;
  /** Stops delivery and input but keeps the terminal alive on the writer. */
  detach(): void;
  /** Explicit close: destroys the PTY. */
  close(): void;
  /** A buffered handle accepts whole events and owns frame sizing, pacing and cancellation. */
  readonly buffersInput?: boolean;
  /** False when the event was not accepted. Never replay input after a lost link. */
  input(bytes: Uint8Array): boolean;
  resize(cols: number, rows: number): void;
  /** `offset` is the byte offset of the first byte of `bytes`. */
  onOutput(callback: (bytes: Uint8Array, offset: number) => void): Unsubscribe;
  /** Output in `[from, to)` is gone from the writer's ring. */
  onGap(callback: (from: number, to: number) => void): Unsubscribe;
  onExit(callback: (exit: TerminalExit) => void): Unsubscribe;
  onState(callback: (state: TerminalLinkState) => void): Unsubscribe;
  onError(callback: (code: TerminalErrorCode) => void): Unsubscribe;
  onInputLost?(callback: () => void): Unsubscribe;
  /** An existing shell needs an admitted Control-C before accepting more input. */
  onInputGateChange?(callback: (gated: boolean) => void): Unsubscribe;
}

export interface TerminalTransport {
  open(request: TerminalOpenRequest): TerminalHandle;
}

export type TerminalLimits = {
  maxTabs: number;
  minSize: number;
  maxSize: number;
  /** Largest decoded input chunk in one frame. */
  maxInputChunkBytes: number;
  /** Client frame bucket per second, with burst. */
  framesPerSecond: number;
  frameBurst: number;
  /** Decoded input byte bucket per second, with burst. */
  inputBytesPerSecond: number;
  inputByteBurst: number;
  /** Maximum bytes waiting for rate tokens. One input event is admitted whole. */
  maxQueuedInputBytes: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  maxReconnectAttempts: number;
};

// The draft limits a client to two terminals per writer. The model allows more per thread and
// relies on the `busy` error, because that budget is shared across threads of one machine.
export const DEFAULT_TERMINAL_LIMITS: TerminalLimits = {
  maxTabs: 8,
  minSize: 1,
  maxSize: 500,
  maxInputChunkBytes: TERMINAL_FRAME_BYTES,
  framesPerSecond: 64,
  frameBurst: 64,
  inputBytesPerSecond: 64 * 1024,
  inputByteBurst: 64 * 1024,
  maxQueuedInputBytes: 64 * 1024,
  reconnectBaseMs: 500,
  reconnectMaxMs: 10_000,
  maxReconnectAttempts: 8,
};

// ---------------------------------------------------------------------------------------------
// Capability
// ---------------------------------------------------------------------------------------------

type TerminalMachine = Pick<Machine, "terminalInstance" | "terminalInventoryPending" | "inventorySeq">;

/** A machine advertises terminal support by publishing a daemon-instance id. */
export function machineSupportsTerminal(machine: TerminalMachine | null | undefined): boolean {
  return isTerminalHandle(machine?.terminalInstance);
}

export type TerminalAvailability = "available" | "waiting_inventory" | "unsupported" | "offline";

export function terminalAvailability(
  machine: (TerminalMachine & Pick<Machine, "online">) | null | undefined,
  connection: ConnectionState,
): TerminalAvailability {
  if (machine?.terminalInventoryPending) return "waiting_inventory";
  if (!machine || connection !== "connected" || !machine.online) return "offline";
  if (machineSupportsTerminal(machine)) return "available";
  return machine.inventorySeq === undefined ? "offline" : "unsupported";
}

/** A thread that can carry a new terminal on a machine, standing for its project. */
export type TerminalCandidate = { thread: ThreadId; projectId: string; project: string };

export type TerminalContext = {
  threads: readonly ThreadSummary[];
  projects: readonly Project[];
  connection: ConnectionState;
  /** Leaves out threads this client cannot open a terminal on. */
  writable: (thread: ThreadSummary) => boolean;
  /** Threads viewed on this client, most recent first. They come before the others. */
  recent?: readonly ThreadId[];
};

type TerminalHost = Pick<Machine, "id" | "online" | "terminalInstance" | "terminalInventoryPending" | "inventorySeq" | "terminalPolicy">;

/**
 * §5.12's rules for a terminal on `machine`: it advertises one, its effective mode is `account`, and a thread in a project
 * registered there (never a scratch thread) can carry it. Each project is represented by its most recently viewed, else most
 * recently used, thread. Empty where no terminal is allowed.
 */
export function terminalCandidates(machine: TerminalHost, context: TerminalContext): TerminalCandidate[] {
  const policy = machine.terminalPolicy;
  if (terminalAvailability(machine, context.connection) !== "available" ||
      !policy || (policy.localOverride ?? policy.mode) !== "account") return [];
  const registered = new Map(context.projects.filter(project => project.machineId === machine.id)
    .map(project => [project.id, project.name]));
  const recent = context.recent ?? [];
  const rank = (thread: ThreadSummary) => {
    const at = recent.indexOf(thread.id);
    return at < 0 ? recent.length : at;
  };
  const latest = new Map<string, ThreadSummary>();
  for (const thread of [...context.threads].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)) {
    const { machineId, projectId, scratch } = thread.location;
    if (machineId !== machine.id || scratch || !projectId || !registered.has(projectId) || latest.has(projectId) ||
        thread.archived || !context.writable(thread)) continue;
    latest.set(projectId, thread);
  }
  return [...latest].map(([projectId, thread]) => ({ thread: thread.id, projectId, project: registered.get(projectId)! }));
}

/** Where a terminal for signing a runtime in can open on one machine: a thread, or one per project to choose from. */
export type SignInTerminalTarget =
  | { kind: "thread"; thread: ThreadId }
  | { kind: "pick"; candidates: readonly TerminalCandidate[] };

export function signInTerminalTarget(machine: TerminalHost, context: TerminalContext): SignInTerminalTarget | undefined {
  const candidates = terminalCandidates(machine, context);
  if (candidates.length === 0) return undefined;
  return candidates.length === 1 ? { kind: "thread", thread: candidates[0]!.thread } : { kind: "pick", candidates };
}

/**
 * Shows a thread's terminals through `show` and leaves one new tab focused. It sends no input to any of them. `before` is
 * how many the thread had before it was brought on screen: a terminal view that mounted on the way has already opened the
 * first one.
 */
export function openNewTerminalTab(tabs: TerminalTabs, show: () => void, before = tabs.getSnapshot().tabs.length): void {
  show();
  // A panel that appeared with no tabs has already opened one itself.
  if (before === 0 && tabs.getSnapshot().tabs.length > 0) return;
  tabs.setPanelVisible(true);
  tabs.add();
}

// ---------------------------------------------------------------------------------------------
// Input rate limiter (client frame and decoded byte budgets)
// ---------------------------------------------------------------------------------------------

export interface TerminalRateLimiter {
  tryTake(frames: number, bytes: number): boolean;
  /** Milliseconds until the cost fits, at least 1. */
  waitMs(frames: number, bytes: number): number;
}

/** The draft budget is per client per writer. Share one limiter across threads of a machine. */
export function createTerminalRateLimiter(
  limits: TerminalLimits = DEFAULT_TERMINAL_LIMITS,
  now: () => number = Date.now,
): TerminalRateLimiter {
  let frames = limits.frameBurst;
  let bytes = limits.inputByteBurst;
  let last = now();
  const refill = (): void => {
    const current = now();
    const seconds = Math.max(0, current - last) / 1000;
    last = current;
    frames = Math.min(limits.frameBurst, frames + seconds * limits.framesPerSecond);
    bytes = Math.min(limits.inputByteBurst, bytes + seconds * limits.inputBytesPerSecond);
  };
  return {
    tryTake(cost, size) {
      refill();
      if (frames < cost || bytes < size) return false;
      frames -= cost;
      bytes -= size;
      return true;
    },
    waitMs(cost, size) {
      refill();
      const frameWait = Math.max(0, cost - frames) / limits.framesPerSecond;
      const byteWait = Math.max(0, size - bytes) / limits.inputBytesPerSecond;
      return Math.max(1, Math.ceil(Math.max(frameWait, byteWait) * 1000));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Tab model
// ---------------------------------------------------------------------------------------------

export type TerminalTabState = "connecting" | "live" | "reconnecting" | "exited" | "closed";
type InputNotice = "queue_full" | "not_sent" | "clear_input";

export type TerminalTabView = {
  id: string;
  title: string;
  state: TerminalTabState;
  /** Set for `exited` and `closed` tabs that ended on the writer's side. */
  exit?: TerminalExit;
  /** Set when the tab closed because of a terminal-local error. */
  error?: TerminalErrorCode;
  inputNotice?: InputNotice;
};

export type TerminalTabsSnapshot = {
  tabs: readonly TerminalTabView[];
  focusedId: string | null;
  panelVisible: boolean;
  canAdd: boolean;
};

/** The renderer. Bytes go here and nowhere else. */
export interface TerminalSink {
  write(bytes: Uint8Array): void;
  /** Output in `[from, to)` was lost: reset the parser state and show the loss. */
  gap(from: number, to: number): void;
  /** A replay from offset zero follows: discard the screen and parser state. */
  reset(): void;
  /** Flush any incomplete text encoding after the final byte. */
  end?(): void;
}

export type AddTabResult =
  | { ok: true; id: string }
  | { ok: false; reason: "unsupported" | "offline" | "limit" | "invalid_size" | "disposed" };

export type InputResult = {
  /** Bytes accepted for sending, possibly after a short rate-limit wait. */
  accepted: number;
  /** Bytes discarded. Lengths only. */
  dropped: number;
  reason?: "unknown_tab" | "not_live" | "queue_full";
};

export type TerminalTabsOptions = {
  threadId: ThreadId;
  transport: TerminalTransport;
  /** Read live: the thread writer's current machine record. */
  machine: () => (TerminalMachine & Pick<Machine, "id" | "online">) | undefined;
  connection?: () => ConnectionState;
  limits?: TerminalLimits;
  limiter?: TerminalRateLimiter;
  now?: () => number;
  schedule?: (callback: () => void, ms: number) => Unsubscribe;
  newId?: () => string;
  /** Hears the writer refuse a terminal for want of the thread's directory, and a terminal that opens. */
  onWorktreeAccess?: (refused: boolean) => void;
};

export interface TerminalTabs {
  getSnapshot(): TerminalTabsSnapshot;
  subscribe(listener: () => void): Unsubscribe;
  /** Opens a new terminal in a new tab, focuses it and shows the panel. */
  add(size?: { cols: number; rows: number }): AddTabResult;
  /** Destroys the terminal and removes the tab. */
  close(id: string): boolean;
  focus(id: string): boolean;
  /** Hiding detaches every terminal without closing it. Showing re-attaches and replays. */
  setPanelVisible(visible: boolean): void;
  /** Terminal title events from the renderer (OSC 0/2) use "terminal"; a user rename uses "user". */
  setTitle(id: string, title: string, source?: "terminal" | "user"): boolean;
  /** Registers a fresh renderer for the tab. It requests the whole scrollback again. */
  attachSink(id: string, sink: TerminalSink): Unsubscribe;
  input(id: string, bytes: Uint8Array): InputResult;
  resize(id: string, cols: number, rows: number): boolean;
  /** Detaches everything without closing terminals (the thread window went away). */
  dispose(): void;
}

type Tab = {
  id: string;
  defaultTitle: string;
  title: string;
  titleLocked: boolean;
  state: TerminalTabState;
  exit?: TerminalExit;
  error?: TerminalErrorCode;
  inputNotice?: InputNotice;
  cols: number;
  inputGated?: boolean;
  rows: number;
  /** Last size the writer is known to have. */
  sentCols: number;
  sentRows: number;
  pendingResize: boolean;
  handle?: TerminalHandle;
  unsubscribe: Unsubscribe[];
  attached: boolean;
  probing: boolean;
  everLive: boolean;
  /** Next byte offset the sink expects. */
  cursor: number;
  sink?: TerminalSink;
  needsReplay: boolean;
  resyncing: boolean;
  replayingExit: boolean;
  attempt: number;
  cancelRetry?: Unsubscribe;
  openDeadline?: number;
  cancelOpenTimeout?: Unsubscribe;
};

type QueuedInput = { tab: Tab; bytes: Uint8Array };

const DEFAULT_SIZE = { cols: 80, rows: 24 };
const FIRST_OPEN_TIMEOUT_MS = 30_000;
const INVENTORY_RECHECK_MS = 250;
const TITLE_LIMIT = 64;
// C0 and C1 control characters.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const defaultSchedule = (callback: () => void, ms: number): Unsubscribe => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

export function createTerminalTabs(options: TerminalTabsOptions): TerminalTabs {
  const limits = options.limits ?? DEFAULT_TERMINAL_LIMITS;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const limiter = options.limiter ?? createTerminalRateLimiter(limits, now);
  const connection = options.connection ?? ((): ConnectionState => "connected");
  let counter = 0;
  const newId = options.newId ?? ((): string => `tab_${++counter}`);
  let titleCounter = 0;

  const tabs: Tab[] = [];
  const listeners = new Set<() => void>();
  const queue: QueuedInput[] = [];
  let queuedBytes = 0;
  let cancelPump: Unsubscribe | undefined;
  let focusedId: string | null = null;
  let visible = false;
  let disposed = false;
  let cached: TerminalTabsSnapshot | undefined;

  const availability = (): TerminalAvailability => terminalAvailability(options.machine(), connection());
  const find = (id: string): Tab | undefined => tabs.find((tab) => tab.id === id);
  const ended = (tab: Tab): boolean => tab.state === "exited" || tab.state === "closed";
  const validSize = (cols: number, rows: number): boolean =>
    [cols, rows].every((value) => Number.isInteger(value) && value >= limits.minSize && value <= limits.maxSize);

  function touch(): void {
    cached = undefined;
    for (const listener of [...listeners]) listener();
  }

  function snapshot(): TerminalTabsSnapshot {
    cached ??= Object.freeze({
      tabs: Object.freeze(tabs.map((tab): TerminalTabView => Object.freeze({
        id: tab.id,
        title: tab.title,
        state: tab.state,
        ...(tab.exit && { exit: tab.exit }),
        ...(tab.error && { error: tab.error }),
        ...(tab.inputGated && !ended(tab) ? { inputNotice: "clear_input" }
          : tab.inputNotice && { inputNotice: tab.inputNotice }),
      }))),
      focusedId,
      panelVisible: visible,
      canAdd: !disposed && tabs.length < limits.maxTabs,
    });
    return cached;
  }

  // Keep only unsent input during a liveness probe. Any actual loss purges it.
  function purge(tab: Tab): void {
    tab.probing = false;
    for (let index = queue.length - 1; index >= 0; index--) {
      const item = queue[index]!;
      if (item.tab !== tab) continue;
      queuedBytes -= item.bytes.byteLength;
      queue.splice(index, 1);
    }
    tab.pendingResize = false;
  }

  const canSend = (tab: Tab): boolean =>
    visible && tab.handle !== undefined && tab.attached && tab.state === "live";

  function inputNotice(tab: Tab, notice: InputNotice): void {
    if (tab.inputNotice === notice) return;
    tab.inputNotice = notice;
    touch();
  }

  function pump(): void {
    cancelPump?.();
    cancelPump = undefined;
    for (;;) {
      const resizing = tabs.find((tab) => tab.pendingResize && canSend(tab));
      const index = queue.findIndex(({ tab }) => !tab.probing);
      const head = queue[index];
      if (!resizing && !head) return;
      if (!resizing && head && !canSend(head.tab)) {
        purge(head.tab);
        continue;
      }
      const size = resizing ? 0 : head!.bytes.byteLength;
      if (!limiter.tryTake(1, size)) {
        cancelPump = schedule(pump, limiter.waitMs(1, size));
        return;
      }
      if (resizing) {
        resizing.pendingResize = false;
        resizing.sentCols = resizing.cols;
        resizing.sentRows = resizing.rows;
        resizing.handle!.resize(resizing.cols, resizing.rows);
        continue;
      }
      queue.splice(index, 1);
      queuedBytes -= size;
      if (!head!.tab.handle!.input(head!.bytes)) {
        purge(head!.tab);
        inputNotice(head!.tab, "not_sent");
      }
    }
  }

  function release(tab: Tab): void {
    tab.cancelRetry?.();
    delete tab.cancelRetry;
    clearOpenTimeout(tab);
    purge(tab);
    for (const off of tab.unsubscribe) off();
    tab.unsubscribe = [];
    tab.attached = false;
  }

  function finish(tab: Tab, error: TerminalErrorCode, action: "detach" | "close" = "detach"): void {
    const handle = tab.handle;
    release(tab);
    delete tab.handle;
    tab.state = "closed";
    tab.error = error;
    if (error === "stale" || error === "denied") {
      tab.sink?.reset();
      tab.title = tab.defaultTitle;
      delete tab.exit;
    }
    if (action === "close") handle?.close();
    else handle?.detach();
    touch();
  }

  function stopExitReplay(tab: Tab): void {
    tab.replayingExit = false;
    tab.attached = false;
    tab.handle?.detach();
  }

  function scheduleRetry(tab: Tab): void {
    tab.cancelRetry?.();
    if (tab.attempt >= limits.maxReconnectAttempts) {
      finish(tab, "unavailable");
      return;
    }
    const delay = Math.min(limits.reconnectMaxMs, limits.reconnectBaseMs * 2 ** tab.attempt);
    tab.cancelRetry = schedule(() => {
      delete tab.cancelRetry;
      if (!visible || !tab.handle || ended(tab) || tab.attached) return;
      const available = availability();
      if (available === "unsupported") {
        finish(tab, "stale");
        return;
      }
      if (available !== "available") {
        // Waiting for the machine or the relay does not consume an attempt.
        scheduleRetry(tab);
        return;
      }
      tab.attempt++;
      tab.handle.attach(tab.cursor);
    }, delay);
  }

  function lost(tab: Tab): void {
    tab.attached = false;
    purge(tab);
    if (ended(tab) || !visible) return;
    tab.state = "reconnecting";
    scheduleRetry(tab);
    touch();
  }

  function wire(tab: Tab, handle: TerminalHandle, instance: string): void {
    const current = (): boolean => tab.handle === handle;
    const offInputGate = handle.onInputGateChange?.(gated => {
      if (!current() || ended(tab)) return;
      tab.inputGated = gated;
      if (!gated) delete tab.inputNotice;
      touch();
    });
    if (offInputGate) tab.unsubscribe.push(offInputGate);
    const offInputLost = handle.onInputLost?.(() => {
      if (current() && !ended(tab)) inputNotice(tab, "not_sent");
    });
    if (offInputLost) tab.unsubscribe.push(offInputLost);
    tab.unsubscribe.push(
      handle.onState((state) => {
        if (!current()) return;
        if (ended(tab)) {
          if (state === "lost") stopExitReplay(tab);
          return;
        }
        if (state === "probing") {
          tab.attached = false;
          tab.probing = true;
        } else if (state === "attaching") {
          tab.attached = false;
          purge(tab);
          tab.cancelRetry?.();
          delete tab.cancelRetry;
          if (tab.state !== "connecting") tab.state = "reconnecting";
          touch();
        } else if (state === "live") {
          tab.probing = false;
          tab.attached = true;
          const reattached = tab.everLive;
          tab.everLive = true;
          clearOpenTimeout(tab);
          delete tab.openDeadline;
          tab.attempt = 0;
          tab.resyncing = false;
          tab.cancelRetry?.();
          delete tab.cancelRetry;
          tab.state = "live";
          options.onWorktreeAccess?.(false);
          if (reattached || tab.cols !== tab.sentCols || tab.rows !== tab.sentRows) {
            if (handle.buffersInput) handle.resize(tab.cols, tab.rows);
            else tab.pendingResize = true;
          }
          touch();
          pump();
        } else {
          lost(tab);
        }
      }),
      handle.onOutput((bytes, offset) => {
        if (!current() || (ended(tab) && !tab.replayingExit)) return;
        const sink = tab.sink;
        if (!sink) {
          // Not consumed: a renderer attached later asks for the whole scrollback again.
          tab.needsReplay = true;
          return;
        }
        const end = offset + bytes.byteLength;
        if (end <= tab.cursor) return;
        if (offset > tab.cursor) {
          // An unexplained gap: reattach from the last contiguous byte.
          if (!tab.resyncing) {
            tab.resyncing = true;
            handle.attach(tab.cursor);
          }
          return;
        }
        const fresh = offset < tab.cursor ? bytes.subarray(tab.cursor - offset) : bytes;
        tab.cursor = end;
        sink.write(fresh);
      }),
      handle.onGap((from, to) => {
        if (!current() || (ended(tab) && !tab.replayingExit) || to <= tab.cursor) return;
        if (!tab.sink) {
          tab.needsReplay = true;
          return;
        }
        if (from > tab.cursor) {
          if (!tab.resyncing) {
            tab.resyncing = true;
            handle.attach(tab.cursor);
          }
          return;
        }
        tab.cursor = to;
        tab.sink?.gap(from, to);
      }),
      handle.onExit((exit) => {
        if (!current()) return;
        // Keep the handle available for a fresh renderer to replay the retained exit.
        // Input and reconnect timers stop immediately, including for a background tab.
        clearOpenTimeout(tab);
        tab.cancelRetry?.();
        delete tab.cancelRetry;
        purge(tab);
        stopExitReplay(tab);
        tab.exit = exit;
        tab.state = exit.reason === "exited" ? "exited" : "closed";
        tab.sink?.end?.();
        touch();
      }),
      handle.onError((code) => {
        if (!current()) return;
        // A writer that cannot verify an attached thread's directory refuses its terminal with one of these (§5.12).
        if (code === "unavailable" || code === "terminal_unpinned") options.onWorktreeAccess?.(true);
        if (ended(tab)) {
          stopExitReplay(tab);
          if (code === "denied" || code === "stale") finish(tab, code);
          return;
        }
        const until = tab.openDeadline;
        if (code === "stale" && !tab.everLive && until !== undefined) {
          // A reconnect may first see the relay's previous signed inventory.
          // Only a new verified instance can replace a handle that never opened.
          waitForReplacement(tab, handle, instance, until);
        } else if (REFUSALS.has(code) || (code === "busy" && !tab.everLive)) {
          finish(tab, code);
        } else if (code === "invalid_cursor") {
          if (tab.cursor === 0) {
            finish(tab, code);
            return;
          }
          tab.cursor = 0;
          tab.sink?.reset();
          handle.attach(0);
        } else {
          lost(tab);
        }
      }),
    );
  }

  function start(tab: Tab): void {
    const machine = options.machine();
    const instance = machine?.terminalInstance;
    if (!machine || !instance) {
      finish(tab, "unavailable");
      return;
    }
    let handle: TerminalHandle;
    try {
      handle = options.transport.open({
        threadId: options.threadId, machineId: machine.id, instance, cols: tab.cols, rows: tab.rows,
      });
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : undefined;
      finish(tab, code === "relay_upgrade_required" || code === "relay_origin_mismatch" ? code : "unavailable");
      return;
    }
    tab.handle = handle;
    wire(tab, handle, instance);
  }

  function clearOpenTimeout(tab: Tab): void {
    tab.cancelOpenTimeout?.();
    delete tab.cancelOpenTimeout;
  }

  function armOpenTimeout(tab: Tab, until: number): void {
    // A lost reply can leave a running shell. Close the handle even if it
    // has to recover the attachment before it can send the close.
    tab.cancelOpenTimeout = schedule(() => finish(tab, "unavailable", "close"), Math.max(0, until - now()));
  }

  function waitForInventory(tab: Tab, until: number, previousInstance?: string): void {
    const state = availability();
    if (state === "unsupported" || now() >= until) {
      finish(tab, "unavailable");
      return;
    }
    if (visible && state === "available" && options.machine()?.terminalInstance !== previousInstance) {
      tab.state = "connecting";
      start(tab);
      touch();
      return;
    }
    tab.cancelRetry = schedule(() => {
      delete tab.cancelRetry;
      waitForInventory(tab, until, previousInstance);
    }, INVENTORY_RECHECK_MS);
  }

  function waitForReplacement(tab: Tab, handle: TerminalHandle, instance: string, until: number): void {
    release(tab);
    delete tab.handle;
    handle.detach();
    tab.state = "reconnecting";
    armOpenTimeout(tab, until);
    waitForInventory(tab, until, instance);
    touch();
  }

  function removeFocus(index: number): void {
    focusedId = tabs[index]?.id ?? tabs[index - 1]?.id ?? null;
  }

  return {
    getSnapshot: snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    add(size = DEFAULT_SIZE) {
      if (disposed) return { ok: false, reason: "disposed" };
      const state = availability();
      if (state === "unsupported" || state === "offline") return { ok: false, reason: state };
      if (tabs.length >= limits.maxTabs) return { ok: false, reason: "limit" };
      if (!validSize(size.cols, size.rows)) return { ok: false, reason: "invalid_size" };
      const number = ++titleCounter;
      const title = number === 1 ? "Terminal" : `Terminal ${number}`;
      const openDeadline = now() + FIRST_OPEN_TIMEOUT_MS;
      const tab: Tab = {
        id: newId(), defaultTitle: title, title, titleLocked: false,
        state: state === "waiting_inventory" ? "reconnecting" : "connecting",
        cols: size.cols, rows: size.rows, sentCols: size.cols, sentRows: size.rows, pendingResize: false,
        unsubscribe: [], attached: false, probing: false, everLive: false, cursor: 0, needsReplay: false,
        resyncing: false, replayingExit: false, attempt: 0, openDeadline,
      };
      tabs.push(tab);
      focusedId = tab.id;
      visible = true;
      armOpenTimeout(tab, openDeadline);
      if (state === "waiting_inventory") waitForInventory(tab, openDeadline);
      else start(tab);
      touch();
      return { ok: true, id: tab.id };
    },

    close(id) {
      const index = tabs.findIndex((tab) => tab.id === id);
      const tab = tabs[index];
      if (!tab) return false;
      const handle = tab.handle;
      const wasOpen = !ended(tab);
      release(tab);
      delete tab.handle;
      if (wasOpen) handle?.close();
      else handle?.detach();
      tabs.splice(index, 1);
      if (focusedId === id) removeFocus(index);
      touch();
      return true;
    },

    focus(id) {
      if (!find(id)) return false;
      if (focusedId !== id) {
        focusedId = id;
        touch();
      }
      return true;
    },

    setPanelVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      for (const tab of tabs) {
        if (!tab.handle) continue;
        if (ended(tab)) {
          if (!next) stopExitReplay(tab);
          continue;
        }
        if (!next) {
          tab.cancelRetry?.();
          delete tab.cancelRetry;
          purge(tab);
          tab.attached = false;
          tab.handle.detach();
        } else {
          tab.state = "reconnecting";
          tab.attempt = 0;
          tab.resyncing = false;
          tab.handle.attach(tab.cursor);
        }
      }
      touch();
    },

    setTitle(id, title, source = "terminal") {
      const tab = find(id);
      if (!tab) return false;
      const clean = Array.from(title.replace(CONTROL, "").trim()).slice(0, TITLE_LIMIT).join("");
      if (source === "terminal") {
        if (tab.titleLocked || !clean || clean === tab.title) return false;
        tab.title = clean;
      } else {
        // An empty user title restores the default and lets terminal titles apply again.
        tab.titleLocked = clean !== "";
        tab.title = clean || tab.defaultTitle;
      }
      touch();
      return true;
    },

    attachSink(id, sink) {
      const tab = find(id);
      if (!tab) return () => undefined;
      const previous = tab.sink;
      tab.sink = sink;
      // A fresh renderer owns no earlier cursor.
      tab.cursor = 0;
      tab.resyncing = false;
      if (tab.handle && visible && (previous || tab.needsReplay || tab.exit) && (tab.attached || tab.everLive)) {
        tab.needsReplay = false;
        tab.replayingExit = ended(tab);
        tab.handle.attach(0);
      }
      return () => {
        if (tab.sink !== sink) return;
        delete tab.sink;
        tab.cursor = 0;
        tab.needsReplay = true;
      };
    },

    input(id, bytes) {
      const tab = find(id);
      if (!tab) return { accepted: 0, dropped: bytes.byteLength, reason: "unknown_tab" };
      if (bytes.length === 0) return { accepted: 0, dropped: 0 };
      if (!canSend(tab) && !tab.probing) {
        inputNotice(tab, "not_sent");
        return { accepted: 0, dropped: bytes.byteLength, reason: "not_live" };
      }
      if (tab.handle?.buffersInput) {
        if (!tab.handle.input(bytes)) {
          const live = canSend(tab) || tab.probing;
          inputNotice(tab, live ? "queue_full" : "not_sent");
          return { accepted: 0, dropped: bytes.byteLength, reason: live ? "queue_full" : "not_live" };
        }
        return { accepted: bytes.byteLength, dropped: 0 };
      }
      // An input event can include both delimiters of a bracketed paste.
      if (bytes.byteLength > limits.maxQueuedInputBytes - queuedBytes) {
        inputNotice(tab, "queue_full");
        return { accepted: 0, dropped: bytes.byteLength, reason: "queue_full" };
      }
      for (let at = 0; at < bytes.byteLength; at += limits.maxInputChunkBytes) {
        const chunk = bytes.slice(at, at + limits.maxInputChunkBytes);
        queue.push({ tab, bytes: chunk });
        queuedBytes += chunk.byteLength;
      }
      pump();
      return { accepted: bytes.byteLength, dropped: 0 };
    },

    resize(id, cols, rows) {
      const tab = find(id);
      if (!tab || !validSize(cols, rows)) return false;
      if (tab.cols === cols && tab.rows === rows) return true;
      tab.cols = cols;
      tab.rows = rows;
      // Only the latest size is sent, and only when the writer can take it.
      if (canSend(tab)) {
        if (tab.handle?.buffersInput) tab.handle.resize(cols, rows);
        else {
          tab.pendingResize = true;
          pump();
        }
      }
      return true;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      cancelPump?.();
      cancelPump = undefined;
      for (const tab of tabs) {
        const handle = tab.handle;
        release(tab);
        handle?.detach();
        delete tab.handle;
      }
      queue.length = 0;
      queuedBytes = 0;
      listeners.clear();
    },
  };
}
