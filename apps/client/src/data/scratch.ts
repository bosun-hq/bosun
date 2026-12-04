// Scratch (临时目录) directories of a machine: listing and permanent removal with signed client commands
// (protocol §5.2.2, #586). Pure TypeScript, no UI imports, so `bun test` covers it from tests/client-scratch.
//
// The contract types are kept here, behind `ScratchSource`, because packages/protocol has no parser for them yet
// (a change there needs a `contract` issue and a second reviewer, AGENTS.md rule 7).
import { ProtocolError } from "@bosun/protocol";

/** §5.2.1: the per-directory admission budget (1 GiB). At this many bytes `scratch_list` reports it as a lower bound. */
export const SCRATCH_BYTE_LIMIT = 1_073_741_824;
/** §5.2.1: a writer keeps at most this many scratch allocations, so a list has at most this many entries. */
export const SCRATCH_LIST_MAX = 64;
/** §5.2.2: a writer answers `invalid` for a deadline more than 300 000 ms ahead of its own clock. */
export const SCRATCH_DEADLINE_MAX_MS = 300_000;
/** The deadline this client signs: a minute under the limit, so a client clock a little ahead of the writer's still passes. */
export const SCRATCH_DEADLINE_MS = 240_000;

export type ScratchState = "idle" | "busy" | "removing";

/** One entry of the private `scratchDirectories` array. The writer's path never reaches the client. */
export type ScratchDirectory = {
  thread: string;
  /** Verified logical regular-file bytes; at `SCRATCH_BYTE_LIMIT` a lower bound; `null` when neither can be verified. */
  bytes: number | null;
  state: ScratchState;
};

/** How a signed removal ended, as far as this client can honestly say. */
export type ScratchRemoveOutcome =
  /** `accepted: applied`: the directory is gone and the slot is free. */
  | { kind: "removed" }
  /** Provider run or queued work uses the directory; nothing was removed. */
  | { kind: "busy" }
  /** The writer cannot verify the root or the directory; nothing was removed. */
  | { kind: "unavailable" }
  /** The writer has no such scratch thread (any more). */
  | { kind: "unknown_thread" }
  /** Another machine is this thread's writer. */
  | { kind: "not_target" }
  /** The signed deadline had passed before the writer acted; nothing was removed. */
  | { kind: "expired" }
  /** The writer does not offer §5.2.2. */
  | { kind: "unsupported" }
  /** Files may or may not be gone (`indeterminate: delivery_unknown`, or no answer). Only a new signed command settles it. */
  | { kind: "unknown" }
  /** The command never left this client. */
  | { kind: "not_sent" }
  /** The device list is frozen after a fork (§11.2): signing is paused until recovery. Nothing was sent. */
  | { kind: "paused" }
  /** The device list is still catching up. Nothing was sent. */
  | { kind: "behind" }
  /** The writer refused the body or deadline (`invalid`): the usual cause is a clock more than a minute off. */
  | { kind: "invalid" }
  /** Any other refusal. */
  | { kind: "failed" };

export interface ScratchSource {
  /** Signs `scratch_list` for the machine. Rejects when the writer refuses or does not answer. */
  list(machine: string): Promise<ScratchDirectory[]>;
  /**
   * Signs `scratch_remove { thread, expiresAt }` with a deadline computed now. It never reuses a command: every call is a
   * new signed id with a new deadline. Call it only after the person confirmed permanent removal.
   */
  remove(machine: string, thread: string): Promise<ScratchRemoveOutcome>;
}

const THREAD_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const STATES: ReadonlySet<string> = new Set<ScratchState>(["idle", "busy", "removing"]);

/** The closed `scratch_list` body (the signer adds `ckpt`). */
export function scratchListBody(): { op: "scratch_list" } {
  return { op: "scratch_list" };
}

/** A fresh deadline in integer UTC milliseconds. Compute it when sending, never when a dialog opens. */
export function removalDeadline(now: number): number {
  return Math.floor(now) + SCRATCH_DEADLINE_MS;
}

/** The closed `scratch_remove` body: the thread and the deadline, and nothing else (no path, no size). */
export function scratchRemoveBody(thread: string, now: number): { op: "scratch_remove"; thread: string; expiresAt: number } {
  if (typeof thread !== "string" || !THREAD_ID.test(thread)) throw new ProtocolError("invalid", "Invalid thread");
  return { op: "scratch_remove", thread, expiresAt: removalDeadline(now) };
}

/** Strict reader of the private `scratchDirectories` array. Anything outside the closed shape is `invalid`. */
export function parseScratchDirectories(value: unknown): ScratchDirectory[] {
  if (!Array.isArray(value) || value.length > SCRATCH_LIST_MAX) throw new ProtocolError("invalid", "Invalid scratch list");
  const seen = new Set<string>();
  return value.map(entry => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new ProtocolError("invalid", "Invalid scratch entry");
    const keys = Object.keys(entry);
    const { thread, bytes, state } = entry as Record<string, unknown>;
    if (keys.length !== 3 || !keys.every(key => key === "thread" || key === "bytes" || key === "state") ||
        typeof thread !== "string" || !THREAD_ID.test(thread) || seen.has(thread) ||
        !(bytes === null || (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0)) ||
        typeof state !== "string" || !STATES.has(state)) {
      throw new ProtocolError("invalid", "Invalid scratch entry");
    }
    seen.add(thread);
    return { thread, bytes, state: state as ScratchState };
  });
}

/**
 * Keeps the previous object for every entry that did not change, and the previous array when nothing did, so a re-read
 * does not rebuild rows (an open menu or dialog stays where it is).
 */
export function mergeScratchRows(prev: readonly ScratchDirectory[] | null, next: readonly ScratchDirectory[]): readonly ScratchDirectory[] {
  if (!prev) return next;
  const merged = next.map(row => {
    const old = prev.find(entry => entry.thread === row.thread);
    return old && old.bytes === row.bytes && old.state === row.state ? old : row;
  });
  return merged.length === prev.length && merged.every((row, index) => row === prev[index]) ? prev : merged;
}

/** Whether `bytes` is a lower bound rather than a measurement. */
export function isLowerBound(bytes: number | null): boolean {
  return bytes !== null && bytes >= SCRATCH_BYTE_LIMIT;
}

/** "12 MB", "≥ 1 GB" at the limit, "—" when the writer could verify neither. */
export function scratchSizeText(bytes: number | null): string {
  if (bytes === null) return "—";
  if (isLowerBound(bytes)) return "≥ 1 GB";
  if (bytes === 0) return "0 KB";
  if (bytes < 1024) return "< 1 KB";
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / 1024 ** 2;
  // 1023.6 MB rounds to 1024 MB, which is just under the limit; never print a number that looks like the limit.
  return `${Math.min(1023, mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb))} MB`;
}

/** Only a state that needs attention is named; an idle directory says nothing. */
export const scratchStateLabels: Record<Exclude<ScratchState, "idle">, string> = { busy: "忙碌", removing: "移除中" };

/** What the row's menu offers. A displayed state never authorizes removal: the writer decides again on every command. */
export type ScratchAction =
  | { kind: "remove"; label: string }
  /** A fence from an earlier removal stays until a current client signs a new one (§5.2.2). */
  | { kind: "resume"; label: string }
  | { kind: "none"; label: string };

export function scratchAction(state: ScratchState, inFlight: boolean): ScratchAction {
  if (inFlight) return { kind: "none", label: "正在移除…" };
  if (state === "busy") return { kind: "none", label: "有任务在使用，暂不能移除" };
  if (state === "removing") return { kind: "resume", label: "继续移除…" };
  return { kind: "remove", label: "移除…" };
}

/** Rows a machine reports as `removing` need a re-read until they leave that state. */
export function needsRefresh(rows: readonly ScratchDirectory[] | null): boolean {
  return !!rows?.some(row => row.state === "removing");
}

type Failure = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed `scratch_remove` threw to an outcome. `sealed` is whether the command was signed: before that nothing
 * can have reached the writer. After it, anything that is not a signed refusal (an `indeterminate` result, no answer, a
 * reply this client could not read, a closed client) is `unknown`, never "failed": the files may be gone.
 */
export function scratchRemoveFailure(error: unknown, sealed = true): ScratchRemoveOutcome {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Failure;
  if (!sealed) {
    if (code === "fork") return { kind: "paused" };
    if (code === "list_behind") return { kind: "behind" };
    return { kind: "not_sent" };
  }
  if (result && typeof result === "object") {
    if (result.outcome === "indeterminate") return { kind: "unknown" };
    switch (result.reason) {
      case "busy": return { kind: "busy" };
      case "unavailable": return { kind: "unavailable" };
      case "unknown_thread": return { kind: "unknown_thread" };
      case "not_target": return { kind: "not_target" };
      case "expired": return { kind: "expired" };
      case "unsupported_op": return { kind: "unsupported" };
      case "invalid": return { kind: "invalid" };
      case "delivery_unknown": return { kind: "unknown" };
      default: return { kind: "failed" };
    }
  }
  // Relay refused the envelope or the connection would not take it: it never left.
  if (code === "not_sent") return { kind: "not_sent" };
  return { kind: "unknown" };
}

/** A removal can be a resume of a fence from an earlier attempt, so no text claims that files are untouched. */
export const scratchRemoveMessages: Record<Exclude<ScratchRemoveOutcome["kind"], "removed">, string> = {
  busy: "这个目录正被任务使用，命令没有执行。",
  unavailable: "这台机器现在无法确认这个目录，命令没有执行。",
  unknown_thread: "这台机器没有找到这个临时目录。",
  not_target: "这个线程不归这台机器管理，命令没有执行。",
  expired: "确认已过期，命令没有执行。",
  unsupported: "这台机器不支持移除临时目录。",
  unknown: "不确定文件是否已经移除。重试会用一条新的签名命令。",
  not_sent: "命令没有发出。",
  paused: "设备列表出现分叉，签名命令已暂停，命令没有发出。",
  behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  invalid: "机器拒绝了这个命令，命令没有执行。两台设备的时钟相差超过一分钟时也会这样。",
  failed: "命令没有完成。",
};

/** A new signed command can still change the result, so the dialog offers 重试 for these. */
export function canRetryRemoval(kind: ScratchRemoveOutcome["kind"]): boolean {
  return kind === "busy" || kind === "unavailable" || kind === "expired" || kind === "unknown" || kind === "not_sent" ||
    kind === "behind" || kind === "invalid" || kind === "failed";
}

/** The list is re-read after any answer that says the machine's state differs from what the row showed. */
export function refreshesList(kind: ScratchRemoveOutcome["kind"]): boolean {
  return kind === "removed" || kind === "unknown_thread" || kind === "unknown" || kind === "busy";
}

/** Waits between re-reads while a row is `removing`: 4 s, doubling to 60 s, then it stops (a manual refresh restarts it). */
export const SCRATCH_REFRESH_FIRST_MS = 4000;
export const SCRATCH_REFRESH_MAX_MS = 60_000;
export const SCRATCH_REFRESH_LIMIT = 12;

/** Any read that did not change the rows counts toward the stop, a failed one included; a change starts the count over. */
export function countUnchanged(unchanged: number, changed: boolean): number {
  return changed ? 0 : unchanged + 1;
}

/** `unchanged` is how many reads in a row showed the same rows. `null` means stop asking. */
export function refreshDelay(unchanged: number): number | null {
  if (unchanged >= SCRATCH_REFRESH_LIMIT) return null;
  return Math.min(SCRATCH_REFRESH_MAX_MS, SCRATCH_REFRESH_FIRST_MS * 2 ** Math.max(0, unchanged));
}
