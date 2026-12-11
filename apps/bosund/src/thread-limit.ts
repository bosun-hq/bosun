import { canonicalBytes, sha256 } from "@bosun/crypto";
import {
  b64u, LIMIT_ITEM, LIMIT_JITTER_MAX_MS, LIMIT_MAX_POSTPONEMENTS, LIMIT_RESUME_TEXT,
  matchesLimitResume, onInconclusiveLimitProbe, parseFailure, parseLimitRecord,
  type LimitResume, type LimitState, type RecordBody,
} from "@bosun/protocol";
import { defaultNewId, type RuntimeAdapter, type RuntimeRoute, type StartRunInput, type StartRunResult } from "./adapters/types.ts";
import { modeRank } from "./adapters/mode.ts";
import { CommandError } from "./commands.ts";
import { gateFailure, ProfileRefusal } from "./profiles.ts";
import type { CommandDisposition, DaemonStore, ThreadInfo } from "./store.ts";
import type { ApplyResult, CommandContext } from "./thread.ts";
import type { ThreadWriter } from "./writer.ts";
import { CODEX } from "./runtimes/codex.ts";
import { evaluate, HOST_PROOF, type ProofSystem } from "./process-proof.ts";
import type { SettledEvidence, Submission } from "./submissions.ts";
import { profilesEnforced } from "./profile-enforcement.ts";

export interface LimitClock {
  now(): number;
  random(): number;
  setTimer(delay: number, tick: () => void): () => void;
}

export interface LimitRuntimeState {
  session: string | null;
  route: RuntimeRoute;
  handoff?: {
    input: StartRunInput;
    pauseId: string;
    /** The continue's run, recorded with the handoff. A release without the stop proof saves none (§8.8). */
    submission?: string;
    command?: { from: string; id: string };
    nativeTurn?: string;
    armed?: boolean;
  };
}

/** Idle rate-limited threads have no scheduled or uncertain work to protect. */
export function limitResumePending(store: DaemonStore, thread: string): boolean {
  if (store.limitRuntime(thread)?.handoff) return true;
  const record = store.item(thread, LIMIT_ITEM);
  if (!record || record.status !== "waiting") return false;
  const { data } = parseLimitRecord(record);
  return data.resumeAt !== null || data.dispatch !== undefined;
}

interface Options {
  settings?: () => StartRunInput["settings"];
  start?: (adapter: RuntimeAdapter, input: StartRunInput) => Promise<StartRunResult>;
  info: ThreadInfo;
  store: DaemonStore;
  writer: ThreadWriter;
  clock: LimitClock;
  canDispatch: () => boolean;
  defaultAutoResume?: (child: boolean) => boolean;
  attempt: () => string | undefined;
  canResumeTask?(attempt: string, pauseId: string): boolean;
  taskPaused?(run: string, limit: LimitState): void;
  open: (saved: LimitRuntimeState) => Promise<RuntimeAdapter>;
  track: (adapter: RuntimeAdapter, result: Extract<Awaited<ReturnType<RuntimeAdapter["startRun"]>>, { ok: true }>, run: string) => void;
  log: (line: string) => void;
  /** The stop proof of a cancelled paused attempt (§5.7), for the child thread of a subtask attempt. */
  stop?: TaskStop;
  proof?: ProofSystem;
  /** The thread is taking or running something else: a pause is not ended under it (§5.7). */
  busy?: () => boolean;
  /** The pause ended without a continue: the queue behind it can run. */
  ended?: () => void;
  /**
   * Decide a carried first turn whose start is no longer in flight, from what this machine can prove. Runs inside the
   * owner's transaction.
   */
  firstTurn?: (row: Submission, evidence: SettledEvidence | null) => void;
}

/** What the daemon knows about a subtask attempt's stop. Every method is synchronous. */
export interface TaskStopState {
  /** Whether a turn of the attempt may still be written to a runtime (durable state only). */
  dispatchOpen(attempt: string): boolean;
  /** The cancel is recorded and its stop is not yet complete. */
  requested(attempt: string): boolean;
  /** Forget the obligation, inside the owner's completing transaction. */
  complete(attempt: string): void;
  /** The thread's startup recovery has finished. */
  recovered(): boolean;
  /** A commit may have let a held acknowledgement go. */
  released(): void;
}

export interface TaskStop extends TaskStopState {
  activeRun(): string | null;
  interrupt(run: string): void;
  /** Interrupt and release the thread's runtime, as far as that stops anything. */
  halt(): Promise<void>;
  /** Finish the attempt's commands and queued follow-ups inside the completing transaction. False: hold. */
  finalize(attempt: string): boolean;
}

export function limitPushGroup(state: LimitState): string {
  return b64u(sha256(canonicalBytes(["bosun.push.limit.v0", state.account, state.window.bucket ?? null,
    state.resetAt ?? state.pauseId])));
}

const MAX_TIMER_DELAY = 60_000;
const APPLIED = { outcome: "accepted", disposition: "applied" } as const;
const dispatched = (run: string) => ({ outcome: "accepted", disposition: "dispatched", run } as const);
const unknown = (run: string) => ({ outcome: "indeterminate", reason: "delivery_unknown", run } as const);
const LIVE_RUN: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);
/** Rolls a transaction back without being a failure. */
const HOLD = new Error("the owner's transaction holds");

export class ThreadLimit {
  private clearTimer: (() => void) | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private revision = 0;
  private closed = false;
  /** Continues whose start has not returned and been recorded: their rows may still be bound. */
  private readonly inFlight = new Set<string>();
  /** The cancelled attempt whose stop is being driven. */
  private stopping: string | undefined;
  private pursuing = false;
  /** When open rows are next looked at: kept across re-arming, so frequent work cannot postpone it. */
  private proveAt: number | undefined;
  private checking: "idle" | "running" | "again" = "idle";

  constructor(private readonly opts: Options) {}

  private get thread() { return this.opts.info.thread; }
  private get saved() { return this.opts.store.limitRuntime(this.thread); }
  private get record() {
    const body = this.opts.store.item(this.thread, LIMIT_ITEM);
    return body ? parseLimitRecord(body) : null;
  }

  get waiting() { return this.record?.status === "waiting"; }
  /** Keep the queue held during recovery, including after persisted acceptance of an active turn. */
  get held() { return this.waiting || !!this.saved?.handoff; }
  get deliveryUnknown() { return this.record?.data.dispatch?.state === "unknown"; }
  get handoffRun() { return this.saved?.handoff?.input.run; }
  get resuming() { return this.queued > 0; }
  private get proof() { return this.opts.proof ?? HOST_PROOF; }
  private get openRows() { return this.opts.store.submissions.open({ thread: this.thread }); }

  private write(run: string, data: LimitState, status: "waiting" | "completed" | "cancelled", commit?: () => void) {
    const taskPaused = status === "waiting" ? this.opts.taskPaused : undefined;
    this.opts.writer.write({ item: LIMIT_ITEM, kind: "limit", run, status, ts: this.opts.clock.now(), data: { ...data } },
      taskPaused ? () => {
        commit?.();
        // Save the matching mailbox effect with the limit record, before the runtime outcome or a restart.
        taskPaused(run, this.record!.data);
      } : commit);
    this.revision++;
  }

  private notice(code: string, text: string, run: string, kind: "notice" | "error" = "notice") {
    const limit = this.record;
    const pushGroup = limit && (code === "usage_limited" || code === "limit_resumed" || code === "limit_resume_stopped")
      ? limitPushGroup(limit.data) : undefined;
    this.opts.writer.write({
      item: defaultNewId(kind === "error" ? "err" : "ntc"), kind, run, ts: this.opts.clock.now(),
      status: kind === "error" ? "failed" : "completed", data: { level: "warning", code, text, ...(pushGroup && { pushGroup }) },
    });
  }

  private scheduled(resetAt: number): number {
    return resetAt + Math.floor(this.opts.clock.random() * (LIMIT_JITTER_MAX_MS + 1));
  }

  /**
   * Persist the adapter's confirmed run record and any resulting pause or handoff transition together. `nativeEnd`:
   * the record is the runtime's own end of the turn.
   */
  recordRun(body: RecordBody, route: RuntimeRoute, nativeEnd?: true) {
    const failure = body.data.failure === undefined ? undefined : parseFailure(body.data.failure);
    const saved = this.saved;
    const handoff = saved?.handoff;
    const previous = this.record;
    const continuing = saved && handoff && previous?.data.pauseId === handoff.pauseId && handoff.input.run === body.item;
    const proof = body.kind === "run" ? this.proofOf(body, nativeEnd) : undefined;
    const ended = body.kind === "run" && !LIVE_RUN.has(body.status);
    if (!continuing && failure?.class !== "usage_limit") {
      if (proof) this.opts.writer.atomic(() => { this.opts.writer.write(body); proof(); });
      else this.opts.writer.write(body);
      if (ended) this.checkStop();
      return;
    }
    this.opts.writer.atomic(() => {
      this.opts.writer.write(body);
      proof?.();
      if (continuing && previous.status === "waiting") {
        const { dispatch: _unknown, ...data } = previous.data;
        this.write(previous.run!, { ...data, autoResume: false, resumeAt: null }, "completed");
        this.notice("limit_resumed", "Continued the paused run", body.item);
        this.finishCommand(handoff, dispatched(body.item));
      }
      if (failure?.class === "usage_limit") {
        const attempt = this.opts.attempt();
        const wasArmed = continuing && (handoff.armed ?? previous.data.autoResume);
        const count = continuing ? previous.data.postponed : 0;
        const resetAt = failure.resetAt;
        const autoResume = resetAt !== null && (continuing
          ? !!wasArmed && count < LIMIT_MAX_POSTPONEMENTS
          : resetAt <= this.opts.clock.now() + 12 * 60 * 60_000 &&
            !!this.opts.defaultAutoResume?.(!!attempt));
        const data: LimitState = {
          pauseId: defaultNewId("pause"), account: failure.account, window: failure.window, resetAt: failure.resetAt,
          autoResume, resumeAt: autoResume ? this.scheduled(failure.resetAt!) : null,
          postponed: autoResume && continuing ? count + 1 : count,
          ...(attempt && { attempt }),
        };
        this.write(body.item, data, "waiting");
        this.opts.store.setLimitRuntime(this.thread, {
          session: continuing ? saved.session : body.native?.thread ?? this.opts.info.nativeThread,
          route,
        });
        this.notice("usage_limited", "A thread paused at its usage limit", body.item);
        if (wasArmed) this.notice(autoResume ? "limit_postponed" : "limit_resume_stopped",
          autoResume ? "Usage is still limited. The continue was postponed." : "Auto-continue stopped", body.item);
      } else if (continuing) {
        if (body.status === "running") {
          this.opts.store.setLimitRuntime(this.thread, {
            ...saved, handoff: { ...handoff, submission: handoff.input.run, armed: handoff.armed ?? previous.data.autoResume,
              ...(body.native?.turn && { nativeTurn: body.native.turn }) },
          });
        } else {
          this.opts.store.setLimitRuntime(this.thread, null);
        }
      }
    });
    this.arm();
    if (ended) this.checkStop();
  }

  /** What a run record says about a submitted turn, to be written with it. */
  private proofOf(body: RecordBody, nativeEnd?: true): (() => void) | undefined {
    const { submissions } = this.opts.store;
    const row = submissions.get(body.item);
    if (!row) return;
    if (row.purpose === "first_turn") {
      // Its receipt is the first message's record; a native end of an unconfirmed one is looked at by the owner.
      if (!nativeEnd || LIVE_RUN.has(body.status) || row.closedAt !== null) return;
      return () => {
        submissions.settle(row.run, "native_end", this.opts.clock.now());
        void this.serial(() => this.settle()).catch(() => this.opts.log(`limit settlement failed thread=${this.thread}`));
      };
    }
    // The confirmed run record of a continue is its receipt.
    const receipt = body.data.trigger === "limit_resume";
    const terminal = nativeEnd && !LIVE_RUN.has(body.status);
    if (!receipt && !terminal) return;
    return () => {
      if (receipt) submissions.markDelivery(row.run, "accepted", row.run);
      if (terminal) {
        submissions.settle(row.run, "native_end", this.opts.clock.now());
        this.closeUnlessStopped(row);
      }
    };
  }

  /** A settled row closes with its settlement, unless an open stop still depends on it (§5.7). */
  private closeUnlessStopped(row: Submission): boolean {
    if (row.attempt && this.opts.stop?.requested(row.attempt)) return false;
    this.opts.store.submissions.close(row.run, this.opts.clock.now());
    return true;
  }

  /** The turn was proven never to have run. */
  private refuseRow(run: string): void {
    const { submissions } = this.opts.store;
    const row = submissions.get(run);
    if (!row) return;
    submissions.markDelivery(run, "refused");
    submissions.settle(run, "refused", this.opts.clock.now());
    this.closeUnlessStopped(row);
  }

  private finishCommand(handoff: NonNullable<LimitRuntimeState["handoff"]>, result: CommandDisposition) {
    const ref = handoff.command;
    if (!ref) return;
    const { store, clock } = this.opts;
    const pending = store.pendingCommand(ref.from, ref.id);
    // A finalized indeterminate result is immutable even if native history later confirms delivery.
    if (pending?.progress.kind === "handoff") {
      store.recordProgress(ref.from, ref.id, pending.digest, this.thread, { kind: "final", result }, clock.now());
    }
  }

  private markUnknown(saved: LimitRuntimeState, state: NonNullable<ReturnType<typeof parseLimitRecord>>) {
    const handoff = saved.handoff!;
    const run = handoff.input.run;
    if (state.status === "waiting" && state.data.dispatch?.run === run) return;
    this.write(state.run!, { ...state.data, autoResume: false, resumeAt: null, dispatch: { state: "unknown", run } },
      "waiting", () => {
        this.opts.store.setLimitRuntime(this.thread, { ...saved, handoff: { ...handoff, submission: run, armed: false } });
        this.finishCommand(handoff, unknown(run));
      });
  }

  async apply(command: LimitResume, ctx: CommandContext): Promise<ApplyResult> {
    const current = this.record;
    if (command.end && !profilesEnforced()) throw new CommandError("unsupported_op");
    if (!current || !matchesLimitResume(command, { ...current, thread: this.thread, run: current.run! })) {
      throw new CommandError("not_limited");
    }
    if (command.end) return this.end(current, ctx);
    if (command.now) {
      if (this.queued > 0 || !this.opts.canDispatch()) throw new CommandError("busy");
      return (await this.serial(() => this.resume(current, ctx)))!;
    }
    // A schedule edit never races a continue, a recovery or a runtime switch: nothing is written while one runs.
    if (this.queued > 0) throw new CommandError("busy");
    if (command.enabled && (current.data.dispatch || this.saved?.handoff)) throw new CommandError("dispatch_unknown");
    if (command.enabled && current.data.resetAt === null) throw new CommandError("no_reset_time");
    this.write(current.run!, {
      ...current.data, autoResume: command.enabled, resumeAt: command.enabled ? this.scheduled(current.data.resetAt!) : null,
      postponed: command.enabled ? 0 : current.data.postponed,
    }, "waiting", () => ctx.persist({ kind: "final", result: APPLIED }));
    this.arm();
    return APPLIED;
  }

  /** `limit_resume { end: true }` (§5.7): end the pause without a continue. No runtime is opened. */
  private end(current: ReturnType<typeof parseLimitRecord>, ctx: CommandContext): ApplyResult {
    // A subtask's pause belongs to its parent: that attempt is cancelled or reassigned instead.
    if (current.data.attempt) throw new CommandError("closed");
    if (this.queued > 0 || this.opts.busy?.()) throw new CommandError("busy");
    // Ending never reconciles or adopts: an unknown delivery is looked at first, with "continue".
    if (this.saved?.handoff || current.data.dispatch) throw new CommandError("dispatch_unknown");
    this.opts.writer.atomic(() => {
      this.endPause("user", "This run will not be continued.");
      ctx.persist({ kind: "final", result: APPLIED });
    });
    this.arm();
    this.opts.ended?.();
    return APPLIED;
  }

  /**
   * End the waiting pause without a continue, inside the caller's transaction: the user ended it, or the thread moved to
   * another runtime. The queue then drains.
   */
  endPause(reason: "user" | "runtime_switched", text: string, runtime?: string): void {
    const current = this.record!;
    const { dispatch: _unknown, ...data } = current.data;
    this.write(current.run!, { ...data, autoResume: false, resumeAt: null }, "cancelled");
    this.opts.store.setLimitRuntime(this.thread, null);
    this.opts.writer.write({
      item: defaultNewId("ntc"), kind: "notice", run: current.run!, ts: this.opts.clock.now(), status: "completed",
      data: { level: "info", code: "limit_ended", reason, text, ...(runtime && { runtime }) },
    });
  }

  /** Hold the owner's queue for work done outside it: no continue, schedule edit or settlement runs until released. */
  reserve(): () => void {
    const gate = Promise.withResolvers<void>();
    void this.serial(() => gate.promise);
    return () => gate.resolve();
  }

  /** The thread's latest pause while it waits under this id. */
  pause(pauseId: string): LimitState | null {
    const current = this.record;
    return current?.status === "waiting" && current.data.pauseId === pauseId ? current.data : null;
  }

  /** A continue's handoff is saved and not yet resolved. */
  get handedOff() { return !!this.saved?.handoff; }

  /** The one owner's queue: no operation starts before the previous one has settled. */
  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    this.clearTimer?.();
    this.clearTimer = undefined;
    this.queued++;
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => {});
    return run.finally(() => {
      if (--this.queued === 0) this.arm();
    });
  }

  async settled() { await this.tail; }

  /** Startup/wake reconciliation uses native history only. */
  async recover() {
    if (this.closed) return;
    if (this.opts.taskPaused) {
      const state = this.record;
      if (state?.status === "waiting") this.opts.taskPaused(state.run!, state.data);
    }
    if (!this.saved?.handoff && !this.openRows.length) return;
    await this.serial(async () => {
      if (this.saved?.handoff) await this.reconcile();
      this.settle();
    });
  }

  /** Settle what this machine itself can prove. Runs in the owner's queue. */
  private settle(): void {
    const { store, clock } = this.opts;
    let released = false;
    for (const row of this.openRows) {
      if (row.boot === "") {
        // Only a change after a readable observation proves a reboot.
        const boot = this.proof.bootId();
        if (boot) store.durable(() => store.submissions.stampBoot(row.run, boot));
        continue;
      }
      if (row.purpose === "first_turn") {
        if (this.inFlight.has(row.run)) continue;
        const evidence = row.settled ?? evaluate(row, false, this.proof);
        store.atomic(() => {
          if (evidence && !row.settled) store.submissions.settle(row.run, evidence, clock.now());
          this.opts.firstTurn?.(store.submissions.get(row.run)!, evidence);
        });
        released = store.submissions.get(row.run)?.closedAt !== null || released;
        continue;
      }
      const evidence = row.settled ?? evaluate(row, this.inFlight.has(row.run), this.proof);
      if (!evidence || row.settled && row.attempt && this.opts.stop?.requested(row.attempt)) continue;
      store.atomic(() => {
        store.submissions.settle(row.run, evidence, clock.now());
        released = this.closeUnlessStopped(row) || released;
      });
    }
    if (released) this.opts.stop?.released();
  }

  /** Drive the stop of a cancelled attempt. Never waited on: the effect that asks for it stays until `completeStop`. */
  requestStop(attempt: string): void {
    if (this.closed) return;
    const first = this.stopping !== attempt;
    this.stopping = attempt;
    if (first) this.pursueStop();
    this.checkStop();
  }

  /** Something the stop may be waiting for happened. */
  checkStop(): void {
    const attempt = this.stopping;
    if (!attempt || this.closed) return;
    if (this.checking !== "idle") {
      this.checking = "again";
      return;
    }
    this.checking = "running";
    void this.completeStop(attempt)
      .catch(() => this.opts.log(`limit stop check failed thread=${this.thread}`))
      .finally(() => {
        const again = this.checking === "again";
        this.checking = "idle";
        if (again) this.checkStop();
      });
  }

  /**
   * One round of stopping what an unproven turn may still be doing. It runs outside the queue, so a start that is still
   * in flight stays reachable.
   */
  private pursueStop(): void {
    const attempt = this.stopping;
    if (!attempt || this.pursuing || this.closed ||
        !this.opts.store.submissions.open({ attempt }).some(row => !row.settled)) return;
    this.pursuing = true;
    void (async () => {
      // Native history can name the exact turn: adopt it before stopping, so that its end is observed.
      if (this.queued === 0 && this.saved?.handoff) await this.serial(async () => { await this.reconcile(); });
      await this.opts.stop?.halt();
      this.checkStop();
    })().catch(() => this.opts.log(`limit stop failed thread=${this.thread}`))
      .finally(() => { this.pursuing = false; });
  }

  /**
   * The settlement gate (§5.7). One synchronous owned transaction decides and writes: the pause, its schedule and saved
   * state, the pending commands and queued follow-ups, the rows and the obligation.
   */
  private completeStop(attempt: string): Promise<boolean> {
    return this.serial(() => {
      const stop = this.opts.stop;
      if (!stop || this.closed) return false;
      const done = () => {
        if (this.stopping === attempt) this.stopping = undefined;
        return true;
      };
      if (!stop.requested(attempt)) return done();
      this.settle();
      const { store, writer, clock } = this.opts;
      let active: string | null = null;
      try {
        writer.atomic(() => {
          if (!stop.recovered()) throw HOLD;
          active = stop.activeRun();
          if (active) throw HOLD;
          if (store.submissions.open({ attempt }).some(row => !row.settled) || !stop.requested(attempt) ||
              !stop.finalize(attempt)) throw HOLD;
          const state = this.record;
          if (state && state.data.attempt === attempt) {
            if (state.status === "waiting") {
              const { dispatch: _unknown, ...data } = state.data;
              this.write(state.run!, { ...data, autoResume: false, resumeAt: null }, "cancelled");
            }
            store.setLimitRuntime(this.thread, null);
          }
          store.submissions.closeAttempt(attempt, clock.now());
          stop.complete(attempt);
        });
      } catch (error) {
        if (error !== HOLD) throw error;
        if (active) stop.interrupt(active);
        return false;
      }
      stop.released();
      return done();
    });
  }

  /** The missing-worktree settlement runs in the owner's queue. It stops no process, so it settles and closes no row. */
  settleMissingWorktree(write: () => void): Promise<void> {
    return this.serial(write);
  }

  private async reconcile(): Promise<string | null> {
    const saved = this.saved;
    const current = this.record;
    const handoff = saved?.handoff;
    if (!handoff || !current || current.data.pauseId !== handoff.pauseId) return null;
    try {
      const adapter = await this.adapter(saved, current.data.account);
      const account = adapter.activeAccount ? await adapter.activeAccount() : (await adapter.checkLimit?.(current.data.window))?.account;
      if (account !== current.data.account || this.closed) throw new CommandError("runtime_unavailable");
      const run = handoff.input.run;
      if (adapter.activeRunId === run && this.confirmed(handoff.input)) return run;
      const adopted = await adapter.adoptContinue?.(handoff.input, handoff.nativeTurn);
      if (adopted && this.confirmed(handoff.input)) {
        this.opts.track(adapter, adopted, run);
        return run;
      }
    } catch {
      // Unavailable history is not proof of refusal.
    }
    const latest = this.record;
    if (!this.closed && latest?.data.pauseId === handoff.pauseId && this.saved?.handoff?.input.run === handoff.input.run) this.markUnknown(saved, latest);
    return null;
  }

  private confirmed(input: StartRunInput): boolean {
    const run = this.opts.store.item(this.thread, input.run);
    return run?.kind === "run" && run.data.trigger === "limit_resume" && run.data.resumes === input.resumes;
  }

  private async adapter(saved: LimitRuntimeState, account: string): Promise<RuntimeAdapter> {
    if (!saved.session || account === "unknown") throw new CommandError("runtime_unavailable");
    const adapter = await this.opts.open(saved);
    const route = adapter.route;
    if (adapter.nativeThreadId !== saved.session || (route && (
      route.provider !== saved.route.provider || route.model !== saved.route.model || modeRank(route.mode) > modeRank(saved.route.mode)
    ))) throw new CommandError("runtime_unavailable");
    return adapter;
  }

  /** A due clock tick or a verified manual command. A probe has no side effects to replay. */
  private async resume(expected: ReturnType<typeof parseLimitRecord>, ctx?: CommandContext): Promise<ApplyResult | undefined> {
    const prior = this.saved;
    if (this.closed || !this.opts.canDispatch()) {
      if (ctx) throw new CommandError("busy");
      return;
    }
    if (ctx && prior?.handoff) {
      const adopted = await this.reconcile();
      if (adopted) return { ...APPLIED, run: adopted };
    }
    const state = this.record;
    if (state?.status !== "waiting" || state.data.pauseId !== expected.data.pauseId) {
      if (ctx) throw new CommandError("not_limited");
      return;
    }
    if (!ctx && (!state.data.autoResume || state.data.resumeAt === null || state.data.resumeAt > this.opts.clock.now())) return;
    const version = this.revision;
    const saved = this.saved;
    const current = () => !this.closed && this.opts.canDispatch() && this.revision === version &&
      (!state.data.attempt || this.opts.canResumeTask?.(state.data.attempt, state.data.pauseId) === true &&
        this.opts.stop?.dispatchOpen(state.data.attempt) !== false);
    if (!current()) return this.stale(ctx);
    let adapter: RuntimeAdapter;
    let result;
    try {
      if (!saved || saved.handoff && !ctx) return;
      adapter = await this.adapter(saved, state.data.account);
      if (!adapter.checkLimit) throw new CommandError("runtime_unavailable");
      result = await adapter.checkLimit(state.data.window);
    } catch (error) {
      if (!current()) return this.stale(ctx);
      if (error instanceof ProfileRefusal) return this.refuseProfile(state, saved!, error, ctx);
      if (ctx) {
        if (this.opts.info.project === null && error instanceof CommandError && error.code === "unavailable") throw error;
        throw new CommandError("runtime_unavailable");
      }
      this.stop(state, true);
      return;
    }
    if (!current()) return this.stale(ctx);
    if (result.account !== state.data.account &&
      !(adapter.runtime === CODEX.id && result.account === null && result.quota.state === "unknown")) {
      if (ctx) throw new CommandError("runtime_unavailable");
      this.stop(state, false);
      return;
    }
    if (result.quota.state === "limited") return this.stillLimited(state, result.quota.resetAt, ctx);
    if (result.quota.state === "unknown" && adapter.runtime === CODEX.id) {
      if (ctx) throw new CommandError("probe_unknown");
      const next = onInconclusiveLimitProbe(state.data, "timer", this.opts.clock.now());
      if (next.outcome === "stopped") this.stop(state, false);
      else if (next.outcome === "postponed") this.postpone(state.run!, next.limit);
      return;
    }
    if (adapter.activeRunId) {
      if (ctx) throw new CommandError("busy");
      this.stop(state, false);
      return;
    }
    const run = defaultNewId("run");
    const settings = this.opts.settings?.();
    const input: StartRunInput = {
      ...(settings && { settings }),
      run, trigger: "limit_resume", resumes: state.run!, delivery: "new", account: state.data.account,
      message: { item: crypto.randomUUID(), text: LIMIT_RESUME_TEXT, origin: "agent", from: this.thread },
    };
    const handoff = { input, pauseId: state.data.pauseId, submission: run, ...(ctx && { command: { from: ctx.from, id: ctx.id } }) };
    // A continue of a subtask attempt is recorded until its turn is proven finished, which needs the boot (§5.7).
    const attempt = state.data.attempt;
    const boot = attempt ? this.proof.bootId() : null;
    if (attempt && boot === null) {
      if (ctx) throw new CommandError("runtime_unavailable");
      this.stop(state, false);
      return;
    }
    this.inFlight.add(run);
    try {
      try {
        this.opts.store.atomic(() => {
          // A cancel or a deletion admitted since the probe commits either before this check or after the row exists.
          if (attempt && (!current() || this.opts.store.deletionFenced(this.thread))) throw HOLD;
          this.opts.store.setLimitRuntime(this.thread, { ...saved, handoff });
          if (attempt) this.opts.store.submissions.insert({
            run, thread: this.thread, attempt, purpose: "limit_resume", runtime: adapter.runtime, boot: boot!,
            createdAt: this.opts.clock.now(),
          });
          ctx?.persist({ kind: "handoff", accepted: dispatched(run), limit: { pauseId: handoff.pauseId, run } });
        });
      } catch (error) {
        if (error !== HOLD) throw error;
        return this.stale(ctx);
      }

      let calling = true;
      const guarded: StartRunInput = {
        ...input, canDispatch: current,
        ...(attempt && { submission: { receiving: ({ pid }: { pid: number }) => calling && this.bind(run, boot!, pid) } }),
      };
      const started = await (this.opts.start ? this.opts.start(adapter, guarded) : adapter.startRun(guarded)).catch(() => null);
      calling = false;
      if (this.confirmed(input)) {
        if (started?.ok) this.opts.track(adapter, started, run);
        return dispatched(run);
      }
      const gated = started && !started.ok ? gateFailure(started.failure) : undefined;
      if (gated) return this.refuseProfile(state, saved, new ProfileRefusal(gated), ctx, run);
      // With a row, the adapter's delivery decides; a start that bound no process wrote nothing.
      const row = this.opts.store.submissions.get(run);
      const refused = !!started && !started.ok && (row
        ? started.delivery === "refused" || !row.process && started.delivery !== "accepted"
        : started.failure?.class !== "transport_error");
      if (started && !started.ok && refused) {
        const scratchUnavailable = this.opts.info.project === null && started.code === "unavailable";
        const reason = scratchUnavailable ? "unavailable" : started.failure?.class === "runtime_unavailable" ? "runtime_unavailable" : "runtime_error";
        this.opts.store.atomic(() => {
          this.refuseRow(run);
          this.opts.store.setLimitRuntime(this.thread, saved);
          ctx?.persist({ kind: "final", result: { outcome: "rejected", reason } });
        });
        if (ctx) throw new CommandError(reason);
        this.stop(state, false);
        return;
      }
      // Some runtimes close during handoff. Leave the queue held and never automatically submit again.
      this.opts.writer.atomic(() => {
        if (row) this.opts.store.submissions.markDelivery(run, started?.delivery ?? "unknown");
        const latest = this.record;
        if (latest?.data.pauseId === handoff.pauseId && this.saved?.handoff?.input.run === run) {
          this.markUnknown({ ...saved, handoff }, latest);
        }
      });
      return unknown(run);
    } finally {
      // The outcome is recorded: an unbound row can now only be unwritten.
      this.inFlight.delete(run);
      if (attempt) {
        this.settle();
        this.checkStop();
      }
    }
  }

  /** The boot a new submission is recorded under; null while it cannot be read. */
  bootId(): string | null { return this.proof.bootId(); }

  /**
   * A carried first turn's start is in flight (§8.1): its row is bound at the transport and is judged only after the
   * start returned and its outcome was recorded.
   */
  trackFirstTurn(run: string, boot: string) {
    this.inFlight.add(run);
    let calling = true;
    return {
      receiving: ({ pid }: { pid: number }) => calling && this.bind(run, boot, pid),
      returned: () => { calling = false; },
      done: () => {
        calling = false;
        this.inFlight.delete(run);
        return this.serial(() => this.settle());
      },
    };
  }

  /** The receiving process of a continue in flight, recorded durably before its first byte (§5.7). */
  private bind(run: string, boot: string, pid: number): boolean {
    const { store, clock } = this.opts;
    const namespace = this.proof.pidNamespace();
    const identity = this.proof.processKey(pid);
    if (!this.inFlight.has(run) || identity.kind !== "present" || !namespace || this.proof.bootId() !== boot) return false;
    try {
      return store.durable(() => store.submissions.bind(run,
        { pid, key: identity.key, group: identity.group, ns: namespace, exe: identity.exe, mode: "inherited" }, clock.now()));
    } catch {
      this.opts.log(`submission binding failed thread=${this.thread}`);
      return false;
    }
  }

  /**
   * The profile gate refused the continue before anything reached the runtime. As for a prompt, a failed run carries the
   * gate's failure and a command gets the gate's own reason; the pause stays, with auto-continue stopped.
   */
  private refuseProfile(state: ReturnType<typeof parseLimitRecord>, saved: LimitRuntimeState, refusal: ProfileRefusal,
    ctx?: CommandContext, run = defaultNewId("run")): undefined {
    this.opts.writer.atomic(() => {
      this.opts.writer.write({ kind: "run", item: run, run, status: "failed", ts: this.opts.clock.now(), data: { failure: refusal.failure } });
      this.refuseRow(run);
      this.opts.store.setLimitRuntime(this.thread, saved);
      ctx?.persist({ kind: "final", result: { outcome: "rejected", reason: refusal.code as "denied" } });
    });
    if (ctx) throw refusal;
    this.stop(state, false);
  }

  private stale(ctx?: CommandContext): undefined {
    if (ctx) throw new CommandError("busy");
  }

  private stillLimited(state: ReturnType<typeof parseLimitRecord>, resetAt: number | null, ctx?: CommandContext): ApplyResult | undefined {
    const data = state.data;
    if (!ctx && (resetAt === null || data.postponed >= LIMIT_MAX_POSTPONEMENTS)) {
      this.stop({ ...state, data: { ...data, resetAt } }, false);
      return;
    }
    const autoResume = (ctx ? !data.dispatch : data.autoResume) && resetAt !== null;
    const next = {
      ...data, resetAt, autoResume, resumeAt: autoResume ? this.scheduled(resetAt!) : null,
      postponed: ctx ? data.postponed : data.postponed + 1,
    };
    if (!ctx) {
      this.postpone(state.run!, next);
      return;
    }
    this.write(state.run!, next, "waiting", () => ctx.persist({ kind: "final", result: APPLIED }));
    return APPLIED;
  }

  private postpone(run: string, next: LimitState) {
    this.opts.writer.atomic(() => {
      this.write(run, next, "waiting");
      this.notice("limit_postponed", "Usage is still limited. The continue was postponed.", run);
    });
  }

  private stop(state: ReturnType<typeof parseLimitRecord>, sessionGone: boolean) {
    this.opts.writer.atomic(() => {
      this.write(state.run!, { ...state.data, autoResume: false, resumeAt: null }, "waiting");
      this.notice(sessionGone ? "runtime_unavailable" : "limit_resume_stopped",
        sessionGone ? "The paused native session is unavailable" : "Auto-continue stopped", state.run!,
        sessionGone ? "error" : "notice");
    });
  }

  arm() {
    this.clearTimer?.();
    this.clearTimer = undefined;
    if (this.closed || this.queued > 0) return;
    const state = this.record;
    const dispatching = this.opts.canDispatch();
    const recovery = dispatching && state?.status === "waiting" && state.data.dispatch !== undefined;
    const resumeAt = dispatching && state?.status === "waiting" ? state.data.resumeAt : null;
    // An unproven turn or an open stop is looked at again every period.
    const proving = this.stopping !== undefined || this.openRows.length > 0;
    const now = this.opts.clock.now();
    this.proveAt = proving ? this.proveAt ?? now + MAX_TIMER_DELAY : undefined;
    if (!recovery && resumeAt === null && !proving) return;
    const delay = Math.max(0, Math.min(MAX_TIMER_DELAY, ...(!recovery && resumeAt !== null ? [resumeAt - now] : []),
      ...(this.proveAt !== undefined ? [this.proveAt - now] : [])));
    this.clearTimer = this.opts.clock.setTimer(delay, () => {
      const failed = () => this.opts.log(`limit scheduler failed thread=${this.thread}`);
      const prove = this.proveAt !== undefined && this.proveAt <= this.opts.clock.now();
      if (prove) {
        this.proveAt = undefined;
        void this.serial(() => this.settle()).then(() => {
          this.pursueStop();
          this.checkStop();
        }).catch(failed);
        if (!recovery && resumeAt === null) return;
      }
      const work = recovery ? this.recover() : resumeAt !== null && resumeAt <= this.opts.clock.now()
        ? this.serial(() => this.resume(state!)) : Promise.resolve(this.arm());
      void work.catch(failed);
    });
  }

  close() {
    this.closed = true;
    this.clearTimer?.();
  }
}
