/**
 * Per-thread command lane scheduler with global barriers for bosund.
 *
 * - Distinct lane keys (typically `threadId`) execute concurrently so a cold-starting
 *   adapter or slow operation on Thread A never delays Thread B.
 * - Operations within the same lane execute strictly FIFO.
 * - Global operations (`enqueueGlobal`, e.g. `mailbox_end`, device sync, thread deletion,
 *   account/project recovery) act as full barriers: they wait for all currently queued
 *   lanes to drain and block any subsequently enqueued lanes until the barrier finishes.
 */

const GLOBAL_BARRIER_OPS: ReadonlySet<string> = new Set([
  "command_result",
  "result_frame",
  "thread_delete",
  "thread_fork",
  "thread_continue_import",
  "pr.checkout",
  "scratch_remove",
  "scratch_list",
  "project_remove",
  "project_add",
  "project_folders",
  "project_folder_add",
  "project_workspaces",
  "task_spawn",
  "task_send",
  "task_cancel",
  "task_reopen",
  "task_retry",
  "task_handoff_preview",
  "task_ack",
  "permission_rule_edit",
  "permission_rule_revoke",
  "permission_rule_list",
  "native_rule_revoke",
  "mcp_auth_start",
  "mcp_auth_callback",
  "quota_refresh",
  "runtime_refresh",
  "usage_history_import",
  "machine_direct_set",
  "terminal_policy_set",
  "runtime_billing_set",
  "runtime_update_checks_set",
  "codex_reset_credit_details",
]);

const GLOBAL_BARRIER_PREFIXES = [
  "machine_",
  "workspace_",
  "mcp_",
  "task_policy_",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts a per-thread lane key from a command envelope or decrypted command body.
 * Returns `null` when the input represents a global / multi-thread barrier operation
 * or carries no valid thread identifier.
 */
export function commandLaneKey(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.t === "string" && raw.t !== "cmd") return null;

  const body = isRecord(raw.body)
    ? raw.body
    : isRecord(raw.cmd)
      ? raw.cmd
      : raw;

  const op = typeof body.op === "string" ? body.op : undefined;
  if (op) {
    if (GLOBAL_BARRIER_OPS.has(op)) return null;
    for (const prefix of GLOBAL_BARRIER_PREFIXES) {
      if (op.startsWith(prefix)) return null;
    }
  }

  // Multi-thread operations must run as global barriers so they cannot race across lanes.
  if (typeof body.sourceThread === "string" || typeof body.parentThread === "string") {
    return null;
  }

  const candidate = typeof body.thread === "string"
    ? body.thread
    : typeof raw.thread === "string"
      ? raw.thread
      : null;

  if (candidate === null) return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class CommandLanes {
  private barrier: Promise<void> = Promise.resolve();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly active = new Set<Promise<void>>();

  constructor(private readonly onError?: (error: unknown) => void) {}

  private reportError(error: unknown): void {
    if (!this.onError) return;
    try {
      this.onError(error);
    } catch {
      // Never allow an error logger failure to poison any lane or barrier.
    }
  }

  /**
   * Schedules global exclusive work after all currently queued work across every lane
   * and prior barriers has settled. Subsequent work waits until this barrier completes.
   */
  enqueueGlobal(work: () => Promise<void>): Promise<void> {
    const deps = [this.barrier, ...this.lanes.values()];
    this.lanes.clear();
    const prev = deps.length === 1 ? deps[0]! : Promise.all(deps).then(() => {});
    const next = prev.then(async () => {
      try {
        await work();
      } catch (error) {
        this.reportError(error);
      } finally {
        this.active.delete(next);
      }
    });
    this.barrier = next;
    this.active.add(next);
    return next;
  }

  /**
   * Schedules work strictly FIFO within `key`, running concurrently with all other
   * distinct lane keys while still respecting global barriers.
   */
  enqueueLane(key: string, work: () => Promise<void>): Promise<void> {
    if (!key) return this.enqueueGlobal(work);
    const prev = this.lanes.get(key) ?? this.barrier;
    const next = prev.then(async () => {
      try {
        await work();
      } catch (error) {
        this.reportError(error);
      } finally {
        if (this.lanes.get(key) === next) this.lanes.delete(key);
        this.active.delete(next);
      }
    });
    this.lanes.set(key, next);
    this.active.add(next);
    return next;
  }

  /** Routes to `enqueueLane` when `key` is a non-empty string, or `enqueueGlobal` otherwise. */
  enqueue(key: string | null | undefined, work: () => Promise<void>): Promise<void> {
    return key ? this.enqueueLane(key, work) : this.enqueueGlobal(work);
  }

  /** Resolves once all currently queued (and transitively queued) work has completed. */
  async idle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.all([...this.active]);
    }
  }

  get activeLaneCount(): number {
    return this.lanes.size;
  }

  get pendingCount(): number {
    return this.active.size;
  }
}
