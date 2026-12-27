import { newThread } from "@bosun/identity";
import { ProtocolError, type PermissionMode } from "@bosun/protocol";
import { isMachineOffline } from "./models/repositories.ts";
import { buildThreadChains, isThreadHandedOver, successorOf, threadHistory, type ThreadChains } from "./models/thread-chain.ts";
import { linkedThreads } from "./models/thread-links.ts";
import type { CreateThreadInput, Machine, MachineId, RuntimeId, ThreadId, ThreadSnapshot, ThreadSummary } from "./types.ts";

/** Packing and uploading a large workspace takes minutes. */
export const MOVE_COMMAND_TIMEOUT_MS = 5 * 60_000;
/** The new machine refuses a creation that reaches it later than this. */
const CREATE_WINDOW_MS = 10 * 60_000;
/** The clocks of two devices can differ by this much. */
const CLOCK_SKEW_MS = 60_000;
/** Another device cannot tell how far the one that started the move got, so it also waits for the packing. */
const ABANDONED_AFTER_MS = MOVE_COMMAND_TIMEOUT_MS + CREATE_WINDOW_MS + CLOCK_SKEW_MS;

export interface MoveThreadInput {
  machineId: MachineId;
  /** The project's directory on that machine. Without one the thread gets a directory of its own. */
  projectId?: string;
  /** `main` goes on in that directory itself, for a thread that worked in it. Otherwise it gets a worktree. */
  workspaceMode?: "main" | "worktree";
  runtimeId: RuntimeId;
  model?: string;
  effort?: string;
  permissionMode: PermissionMode;
}

export interface MoveThreadResult {
  threadId: ThreadId;
  /** Credential files that stayed behind. */
  skipped: string[];
  /** How many more there are than `skipped` lists. */
  skippedMore: number;
  /** Schedules that were cancelled. */
  schedules: number;
  /** Queued messages that went along. */
  queued: number;
  /** The old machine could not be reached, so nothing was fetched from it. */
  offline: boolean;
}

export interface ThreadMoveStatus {
  /** `stopped` waits for someone to finish or cancel it. */
  step: "preparing" | "creating" | "finishing" | "stopped";
  /** Known on the device that started the move, and everywhere once the new thread exists. */
  machineId?: MachineId;
  machineName?: string;
  canFinish: boolean;
  /** Absent when the move can no longer be cancelled. A time in the future says when it can be. */
  cancelAt?: number;
}

/** The machine refused because the thread is moving or was moved, and named the thread that carries on. */
export class ThreadMovedError extends ProtocolError {
  constructor(code: "moving" | "closed", readonly to: ThreadId) {
    super(code, code === "moving"
      ? "这个线程正在换机器，搬完后再发。"
      : "这个线程已搬到另一台机器，这台设备还没收到新的线程，请稍后再发。");
  }
}

/**
 * The thread was created, but its first message failed. The caller opens the thread and keeps the message as a draft.
 * `code` is the one of the failure.
 */
export class ThreadCreatedError extends ProtocolError {
  /** The message may have arrived all the same, so it must not be called undelivered. */
  readonly mayHaveArrived: boolean;

  constructor(readonly threadId: ThreadId, failure: unknown) {
    const mayHaveArrived = isOutcomeUnknown(failure);
    super(
      failure instanceof ProtocolError ? failure.code : "internal",
      `${mayHaveArrived ? "会话已经建好。第一条消息可能已经送到，请先看看对话再决定要不要重发。" : "会话已经建好，但第一条消息没有发出。"}${
        !mayHaveArrived && failure instanceof Error ? failure.message : ""}`,
    );
    this.cause = failure;
    this.mayHaveArrived = mayHaveArrived;
  }
}

/** Reads a refusal that names the thread that carries on. */
export function threadMovedError(result: { reason?: unknown; to?: unknown }): ThreadMovedError | undefined {
  const { reason, to } = result;
  return (reason === "moving" || reason === "closed") && typeof to === "string" && to ? new ThreadMovedError(reason, to) : undefined;
}

/** A move that this device started and that is not over. It holds what only this device knows. */
export interface MoveJob {
  thread: ThreadId;
  to: ThreadId;
  nonce: string;
  input: MoveThreadInput;
  offline: boolean;
  /** Set while the new thread may exist without this device knowing. The new machine creates nothing after this time. */
  createExpiresAt?: number;
}

type CreateSuccessorInput = CreateThreadInput & Required<Pick<CreateThreadInput, "id" | "continues" | "expiresAt">>;

/** What moving a thread needs from a data source. */
export interface MovePort {
  accountId(): string | undefined;
  connected(): boolean;
  /** Every thread, also those another one carries on. */
  allThreads(): readonly ThreadSummary[];
  snapshot(id: ThreadId): ThreadSnapshot | undefined;
  machine(id: MachineId): Machine | undefined;
  isDeleted(id: ThreadId): boolean;
  moveCommand(machineId: MachineId, body: ThreadMoveCommand): Promise<unknown>;
  createSuccessor(input: CreateSuccessorInput): Promise<void>;
  setMeta(id: ThreadId, change: MoveMetaChange): Promise<void>;
  loadJobs(): Promise<readonly MoveJob[]>;
  saveJobs(jobs: readonly MoveJob[]): Promise<void>;
  changed(id: ThreadId): void;
}

/** The port adds the clock of `movedTo` to a `commit`. */
export type ThreadMoveCommand = { op: "thread_move"; thread: ThreadId; to: ThreadId } & (
  | { phase: "prepare"; expiresAt: number }
  | { phase: "commit" | "cancel" }
);

export type MoveMetaChange =
  | { field: "title" | "movedTo"; value: string }
  | { field: "pinned" | "archived"; value: boolean };

const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0);

function readPrepared(raw: unknown): (Omit<MoveThreadResult, "threadId" | "offline"> & { to: ThreadId; package?: unknown }) | null {
  if (typeof raw !== "object" || raw === null) return null;
  const move = raw as Record<string, unknown>;
  if (typeof move.to !== "string") return null;
  return {
    to: move.to,
    ...(move.package && typeof move.package === "object" ? { package: move.package } : {}),
    skipped: Array.isArray(move.skipped) ? move.skipped.filter((p): p is string => typeof p === "string") : [],
    skippedMore: count(move.skippedMore),
    schedules: count(move.schedules),
    queued: count(move.queued),
  };
}

/** Whether a command may have been carried out even though it looks failed. */
export function isOutcomeUnknown(err: unknown): boolean {
  return !(err instanceof ProtocolError) || ["delivery_unknown", "disconnected", "timeout", "internal"].includes(err.code);
}

/**
 * Moves threads between machines, and completes moves that any device left halfway (design §7.3).
 *
 * A thread has one writer for good. Moving it means that a new thread on another machine carries it on, and that the
 * old one is closed. Every step can be repeated, so whoever finds a move halfway can go on with it.
 */
export class ThreadMover {
  private jobs = new Map<ThreadId, MoveJob>();
  private readonly loaded: Promise<void>;
  private readonly steps = new Map<ThreadId, Exclude<ThreadMoveStatus["step"], "stopped">>();
  /** Threads whose machine was told since it last came online. */
  private readonly committed = new Map<ThreadId, MachineId>();
  private view: { byId: ReadonlyMap<ThreadId, ThreadSummary>; chains?: ThreadChains } | null = null;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly port: MovePort, private readonly recoverDelayMs = 1_000) {
    this.loaded = port.loadJobs().then(jobs => {
      for (const job of jobs) this.jobs.set(job.thread, job);
      if (jobs.length > 0) this.scheduleRecovery();
    }, () => {});
  }

  close(): void {
    this.closed = true;
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
  }

  /**
   * Whatever changes threads calls this. A list asks for the chains once for each row, so they are kept, but never
   * longer than the code that runs right now: threads also change in place.
   */
  threadsChanged(): void {
    this.view = null;
  }

  private threads() {
    if (!this.view) {
      this.view = { byId: new Map(this.port.allThreads().map(t => [t.id, t])) };
      queueMicrotask(() => this.threadsChanged());
    }
    return this.view;
  }

  chains(): ThreadChains {
    const view = this.threads();
    return (view.chains ??= buildThreadChains([...view.byId.values()], id => this.port.isDeleted(id)));
  }

  private summary(id: ThreadId): ThreadSummary | undefined {
    return this.threads().byId.get(id);
  }

  /**
   * Whether a refusal that named `to` may send a message there. The word of the machine is not enough: a client signed
   * the choice, or the new thread says itself that it continues the old one.
   */
  carriesOn(from: ThreadId, to: ThreadId): boolean {
    const successor = this.summary(to);
    return successor !== undefined && to !== from && (this.summary(from)?.movedTo === to || successor.continues === from);
  }

  status(id: ThreadId): ThreadMoveStatus | undefined {
    const thread = this.summary(id);
    if (!thread || successorOf(thread)) return undefined;
    const job = this.jobs.get(id);
    const step = this.steps.get(id);
    if (!job && thread.move?.state !== "moving") return undefined;
    const to = job?.to ?? thread.move!.to;
    const successor = this.summary(to);
    const machineId = successor?.location.machineId ?? (job?.to === to ? job.input.machineId : undefined);
    const machineName = machineId ? this.port.machine(machineId)?.name ?? successor?.location.machineName : undefined;
    return {
      step: step ?? "stopped",
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
      canFinish: !step && Boolean(successor ?? job),
      ...(!step && !successor ? { cancelAt: this.cancelAt(thread, job) } : {}),
    };
  }

  private cancelAt(thread: ThreadSummary, job: MoveJob | undefined): number {
    if (job) return job.createExpiresAt ? job.createExpiresAt + CLOCK_SKEW_MS : 0;
    return (thread.move?.at ?? Date.now()) + ABANDONED_AFTER_MS;
  }

  private setStep(id: ThreadId, step?: Exclude<ThreadMoveStatus["step"], "stopped">): void {
    if (step) this.steps.set(id, step);
    else this.steps.delete(id);
    this.port.changed(id);
  }

  private async keep(job: MoveJob): Promise<void> {
    this.jobs.set(job.thread, job);
    await this.port.saveJobs([...this.jobs.values()]);
  }

  private async forget(id: ThreadId): Promise<void> {
    if (this.jobs.delete(id)) await this.port.saveJobs([...this.jobs.values()]);
  }

  async move(id: ThreadId, input: MoveThreadInput): Promise<MoveThreadResult> {
    await this.loaded;
    const thread = this.summary(id);
    const accountId = this.port.accountId();
    if (!thread || !accountId) throw new ProtocolError("unknown_thread", "未找到对应线程");
    if (this.steps.has(id) || this.jobs.has(id) || isThreadHandedOver(thread)) {
      throw new ProtocolError("moving", "这个线程正在换机器，或者已经搬走。");
    }
    const machine = this.port.machine(thread.location.machineId);
    if (thread.location.machineRemoved || !machine?.supportsThreadMove || input.machineId === machine.id) {
      throw new ProtocolError("unsupported", "这个线程所在的机器不支持换机器。");
    }
    // The ID comes first, so that both machines can be told the same one.
    const { thread: to, nonce } = newThread(accountId, input.machineId);
    const job: MoveJob = { thread: id, to, nonce, input, offline: isMachineOffline(machine, this.port.connected()) };
    this.steps.set(id, job.offline ? "creating" : "preparing");
    await this.keep(job);
    return this.run(job);
  }

  private send(id: ThreadId, body: ThreadMoveCommand): Promise<unknown> {
    const machineId = this.summary(id)?.location.machineId;
    if (!machineId) return Promise.reject(new ProtocolError("unknown_thread", "未找到对应线程"));
    return this.port.moveCommand(machineId, body);
  }

  private async run(job: MoveJob): Promise<MoveThreadResult> {
    const { thread: id, to } = job;
    try {
      let prepared: ReturnType<typeof readPrepared> = null;
      if (!job.offline) {
        this.setStep(id, "preparing");
        prepared = await this.prepare(job);
      }
      this.setStep(id, "creating");
      await this.create(job, prepared?.package);
      this.setStep(id, "finishing");
      await this.handOver(id, to);
      return {
        threadId: to,
        skipped: prepared?.skipped ?? [],
        skippedMore: prepared?.skippedMore ?? 0,
        schedules: prepared?.schedules ?? 0,
        queued: prepared?.queued ?? 0,
        offline: job.offline,
      };
    } finally {
      this.setStep(id);
    }
  }

  private async prepare(job: MoveJob) {
    const { thread, to } = job;
    let raw: unknown;
    try {
      raw = await this.send(thread, { op: "thread_move", thread, phase: "prepare", to, expiresAt: Date.now() + MOVE_COMMAND_TIMEOUT_MS });
    } catch (err) {
      // The new thread was never asked for, so it is safe to take the freeze back, whether or not it happened.
      if (isOutcomeUnknown(err)) await this.giveUp(job);
      else if (!job.createExpiresAt || (err instanceof ThreadMovedError && err.to !== to)) await this.forget(thread);
      throw err;
    }
    const prepared = readPrepared(raw);
    if (!prepared) {
      await this.giveUp(job);
      throw new ProtocolError("invalid", "机器返回的内容无法识别");
    }
    if (prepared.to !== to) {
      // Another device was first. Its move goes on.
      await this.forget(thread);
      throw new ThreadMovedError("moving", prepared.to);
    }
    return prepared;
  }

  private async create(job: MoveJob, bundle: unknown): Promise<void> {
    const chain = this.chains();
    const thread = this.summary(job.thread)!;
    const { input } = job;
    // Threads of a project name its current main chat, also when that one has moved since.
    const parent = thread.parentThreadId ? this.summary(chain.current(thread.parentThreadId)) : undefined;
    const opener = thread.homeThreadId ?? (parent?.role === "project" ? parent.id : undefined);
    const home = opener ? chain.current(opener) : undefined;
    const head = chain.heads.find(t => t.id === chain.current(thread.id));
    const context = thread.role === "project" ? head?.projectContext : undefined;
    const tickets = thread.role === "project" ? head?.tickets?.filter(t => !t.closed) : undefined;
    const members = [...chain.members(job.thread)];
    // Sent again with the same time: a later one would outlast the wait of a device that wants to cancel.
    const expiresAt = job.createExpiresAt ?? Date.now() + CREATE_WINDOW_MS;
    await this.keep({ ...job, createExpiresAt: expiresAt });
    try {
      await this.port.createSuccessor({
        id: { thread: job.to, nonce: job.nonce },
        continues: {
          thread: job.thread,
          history: threadHistory(members.flatMap(id => this.port.snapshot(id) ?? [])),
          ...(bundle ? { package: bundle } : {}),
        },
        expiresAt,
        machineId: input.machineId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        workspaceMode: input.projectId ? input.workspaceMode ?? "worktree" : "scratch",
        runtimeId: input.runtimeId,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        permissionMode: input.permissionMode,
        ...(thread.role ? { role: thread.role } : {}),
        ...(home ? { home } : {}),
        ...(context ? { context } : {}),
        ...(home && head?.brief ? { brief: head.brief } : {}),
        ...(tickets?.length ? { tickets } : {}),
        links: linkedThreads(chain.heads, job.thread).map(t => t.id),
        title: thread.title,
        text: "",
      });
    } catch (err) {
      if (err instanceof ThreadCreatedError || (err instanceof ProtocolError && err.code === "thread_exists")) return;
      if (this.summary(job.to)) return;
      if (isOutcomeUnknown(err)) throw new ProtocolError("delivery_unknown", "新机器还没有确认。新的线程出现后会自动接上，也可以稍后取消。");
      const { createExpiresAt: _, ...unsent } = job;
      await this.giveUp(unsent);
      throw err;
    }
  }

  /** Takes a move back whose new thread certainly does not exist. */
  private async giveUp(job: MoveJob): Promise<void> {
    await this.keep(job);
    // Resuming a move whose creation is still open must not take it back.
    if (job.createExpiresAt) return;
    if (!job.offline) {
      try {
        await this.send(job.thread, { op: "thread_move", thread: job.thread, phase: "cancel", to: job.to });
      } catch {
        // The job stays, so that this device can cancel again at once.
        return;
      }
    }
    await this.forget(job.thread);
  }

  /** The new thread exists: name it as the one that carries on, and close the old one. */
  private async handOver(id: ThreadId, to: ThreadId): Promise<void> {
    const old = this.summary(id);
    if (!old) return;
    const chosen = successorOf(old);
    if (chosen && chosen !== to) {
      // Another device was first. Both new threads stay, and the old one goes on in the other.
      await this.forget(id);
      throw new ThreadMovedError("closed", chosen);
    }
    const successor = this.summary(to);
    // Always sent: this device may be the only one that shows the name on the new thread so far.
    if (old.title !== old.id) await this.port.setMeta(to, { field: "title", value: old.title });
    if (old.pinned && !successor?.pinned) await this.port.setMeta(to, { field: "pinned", value: true });
    if (old.archived && !successor?.archived) await this.port.setMeta(to, { field: "archived", value: true });
    if (old.movedTo !== to) await this.port.setMeta(id, { field: "movedTo", value: to });
    await this.forget(id);
    const machine = this.port.machine(old.location.machineId);
    const commit = this.commit(old, to);
    // An offline machine finds it in its mailbox.
    if (machine?.online) await commit;
  }

  private async commit(old: ThreadSummary, to: ThreadId): Promise<void> {
    if (old.location.machineRemoved) return;
    this.committed.set(old.id, old.location.machineId);
    try {
      await this.send(old.id, { op: "thread_move", thread: old.id, phase: "commit", to });
    } catch {
      // `movedTo` already decides. Every device sends the commit again when it next sees the machine.
    }
  }

  async finish(id: ThreadId): Promise<MoveThreadResult> {
    await this.loaded;
    const thread = this.summary(id);
    const job = this.jobs.get(id);
    const to = job?.to ?? thread?.move?.to;
    if (!thread || !to || this.steps.has(id)) throw new ProtocolError("moving", "这个线程正在换机器。");
    if (this.summary(to)) {
      this.setStep(id, "finishing");
      try {
        await this.handOver(id, to);
      } finally {
        this.setStep(id);
      }
      return { threadId: to, skipped: [], skippedMore: 0, schedules: 0, queued: 0, offline: job?.offline ?? false };
    }
    if (!job) throw new ProtocolError("not_here", "只有开始搬的那台设备能接着搬。");
    const machine = this.port.machine(thread.location.machineId);
    return this.run({ ...job, offline: job.offline && isMachineOffline(machine, this.port.connected()) });
  }

  async cancel(id: ThreadId): Promise<void> {
    await this.loaded;
    const thread = this.summary(id);
    const job = this.jobs.get(id);
    const to = job?.to ?? thread?.move?.to;
    if (!thread || !to || this.steps.has(id)) throw new ProtocolError("moving", "这个线程正在换机器。");
    if (this.summary(to)) throw new ProtocolError("thread_exists", "新的线程已经建好，不能再取消。");
    if (this.cancelAt(thread, job) > Date.now()) throw new ProtocolError("too_early", "新的线程还可能出现，请稍后再取消。");
    if (!job?.offline) await this.send(id, { op: "thread_move", thread: id, phase: "cancel", to });
    await this.forget(id);
    this.port.changed(id);
  }

  /** Looks for moves to complete, soon after threads or machines changed. */
  scheduleRecovery(): void {
    if (this.closed || this.recoverTimer) return;
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null;
      void this.recover().catch(() => {});
    }, this.recoverDelayMs);
  }

  private async recover(): Promise<void> {
    if (this.closed || !this.port.connected()) return;
    for (const [id, machineId] of this.committed) {
      if (!this.port.machine(machineId)?.online) this.committed.delete(id);
    }
    const threads = this.port.allThreads();
    for (const thread of threads) {
      if (this.steps.has(thread.id) || thread.move?.state === "moved") continue;
      const chosen = successorOf(thread);
      if (chosen) {
        const machine = this.port.machine(thread.location.machineId);
        if (machine?.online && machine.supportsThreadMove && !this.committed.has(thread.id)) void this.commit(thread, chosen);
        continue;
      }
      // The machine or this device named the new thread before it existed, so its appearance completes the move.
      const job = this.jobs.get(thread.id);
      const to = job?.to ?? thread.move?.to;
      if (!to) continue;
      if (thread.move?.state === "cancelled" && thread.move.to === to) {
        // Somebody took the move back, and the old thread goes on. This device has nothing left to wait for.
        if (job && this.cancelAt(thread, job) <= Date.now()) await this.forget(thread.id);
        continue;
      }
      if (this.summary(to)?.continues !== thread.id) continue;
      this.setStep(thread.id, "finishing");
      try {
        await this.handOver(thread.id, to);
      } finally {
        this.setStep(thread.id);
      }
    }
  }

  /**
   * Sends a message to the thread that stands for `id` now. It is sent once more only after a machine clearly refused
   * it and named a thread that is known to carry it on.
   */
  async deliver(id: ThreadId, send: (target: ThreadId, moved: boolean) => Promise<void>): Promise<void> {
    const target = this.chains().current(id);
    const thread = this.summary(target);
    if (this.steps.has(target) || (thread && isThreadHandedOver(thread))) {
      throw new ThreadMovedError(thread && successorOf(thread) ? "closed" : "moving", (thread && successorOf(thread)) ?? thread?.move?.to ?? target);
    }
    try {
      await send(target, target !== id);
    } catch (err) {
      if (!(err instanceof ThreadMovedError) || !this.carriesOn(target, err.to)) throw err;
      await send(err.to, true);
    }
  }
}
