// A paused subtask on a second machine, for the tests of the stop proof (protocol §5.7): a parent writer, a target
// writer whose child hit its usage limit, a controllable child runtime and a boot identifier the test can change.
// Test-only.
import { LIMIT_ITEM, parseLimitRecord } from "@bosun/protocol";
import { usageLimit } from "../adapters/failures.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import {
  transportGate, type AdapterConfig, type QuotaProbe, type RunOutcome, type RuntimeAdapter, type StartRunInput,
  type StartRunResult,
} from "../adapters/types.ts";
import type { Bosund } from "../bosund.ts";
import type { MachineIdentity } from "../identity.ts";
import { pidNamespace, processKey, type ProofSystem } from "../process-proof.ts";
import type { DaemonStore } from "../store.ts";
import type { LimitClock } from "../thread-limit.ts";
import type { AdapterFactory } from "../thread.ts";
import { fixture, TestClient, until, type Fixture } from "./e2e.ts";

export class Clock implements LimitClock {
  private time = Date.now();
  private timers = new Map<symbol, { at: number; tick: () => void }>();
  now = () => this.time;
  random = () => 0.5;
  setTimer(delay: number, tick: () => void) {
    const key = Symbol();
    this.timers.set(key, { at: this.time + delay, tick });
    return () => { this.timers.delete(key); };
  }
  jumpTo(time: number) {
    this.time = time;
    for (const [key, timer] of [...this.timers]) {
      if (timer.at > time || !this.timers.delete(key)) continue;
      timer.tick();
    }
  }
  /** One periodic look at open rows and stops. */
  period() { this.jumpTo(this.time + 61_000); }
}

/** What the next continue does once it reaches the runtime's final gate. */
export type Next = "accept" | "complete" | "limited" | "unknown" | "refuse" | "hang";

const ACCOUNT = "acct_fixture";
const failedHandoff = { class: "transport_error", retryable: false, message: "handoff lost" } as const;

/** The child's runtime. A turn it reports itself is native; ending the adapter is not. */
export class ChildRuntime {
  boot = "boot-1";
  next: Next = "accept";
  /** A first turn with this text ends at the usage limit. */
  limitText = "hit limit";
  /** Whether an interrupt ends the turn the way a runtime reports it. */
  interruptEnds = true;
  /** As a shared server: closing the adapter does not end the work. */
  shared = false;
  probeGate: Promise<void> | undefined;
  /** Continues that reached the runtime's start call. */
  readonly starts: StartRunInput[] = [];
  readonly interrupts: string[] = [];
  closes = 0;
  /** Message ids native history knows as finished. */
  readonly history = new Set<string>();
  /** Lets a hanging start go on, as the given outcome. */
  release: ((next: Exclude<Next, "hang">) => void) | undefined;
  /** Ends the live turn the way the runtime reports it. */
  finish: ((status: "completed" | "interrupted" | "limited") => void) | undefined;
  runtime: RuntimeAdapter["runtime"] = "codex";

  constructor(readonly clock: Clock) {}

  readonly proof: ProofSystem = {
    platform: process.platform, bootId: () => this.boot, pidNamespace: () => pidNamespace(), processKey: pid => processKey(pid),
  };

  open: AdapterFactory = async (_thread, config) => {
    const session = config.resume ?? "native-session";
    config.sink.nativeThread?.(session);
    let active: string | null = null;
    let end: ((outcome: RunOutcome) => void) | undefined;
    const emit = (input: StartRunInput, status: "running" | RunOutcome["status"], failure?: RunOutcome["failure"], native?: true) => {
      config.sink.record({
        kind: "run", item: input.run, run: input.run, status, ts: config.now!(),
        native: { provider: this.runtime, thread: session, turn: "native-" + input.message.item },
        data: { trigger: input.trigger, ...(input.resumes && { resumes: input.resumes }), ...(failure && { failure }) },
      }, ...(native ? [native] as const : []));
    };
    const turn = (input: StartRunInput, next: Exclude<Next, "hang">): StartRunResult => {
      const gate = transportGate(input, process.pid);
      if (gate) return { ok: false, code: gate, delivery: "refused" };
      if (next === "refuse") return { ok: false, code: "runtime_error", delivery: "refused" };
      if (next === "unknown") return { ok: false, code: "runtime_error", failure: failedHandoff, delivery: "unknown" };
      active = input.run;
      if (!input.resumes) config.sink.record({
        item: input.message.item, kind: "user_message", run: input.run, status: "completed", ts: config.now!(),
        data: { text: input.message.text, delivery: input.delivery, origin: input.message.origin },
      });
      emit(input, "running");
      const done = Promise.withResolvers<RunOutcome>();
      end = done.resolve;
      this.finish = status => {
        if (active !== input.run) return;
        active = null;
        const result = status === "limited" ? "failed" : status;
        const failure = status === "limited"
          ? usageLimit(ACCOUNT, { kind: "five_hour", bucket: "codex" }, this.clock.now() + 3_600_000) : undefined;
        emit(input, result, failure, true);
        done.resolve({ run: input.run, status: result, native: true, ...(failure && { failure }) });
      };
      if (next === "complete") this.finish("completed");
      if (next === "limited") this.finish("limited");
      return { ok: true, done: done.promise, delivery: "accepted" };
    };
    const runtime = this;
    return {
      runtime: this.runtime, route: { provider: "fixture", model: "test-model", mode: "read_only" as const },
      runtimeGen: config.runtimeGen, steerSemantics: "same_turn", nativeThreadId: session,
      get activeRunId() { return active; },
      get activeRunOutlivesClose() { return runtime.shared; },
      checkLimit: async (): Promise<QuotaProbe> => {
        await this.probeGate;
        return { account: ACCOUNT, quota: { state: "available" } };
      },
      startRun: async input => {
        // The child's first turn ends at the limit, which pauses it.
        if (!input.resumes && input.message.text === this.limitText) return turn(input, "limited");
        if (!input.resumes) return turn(input, "accept");
        this.starts.push(input);
        if (this.next !== "hang") return turn(input, this.next);
        const next = await new Promise<Exclude<Next, "hang">>(resolve => { this.release = resolve; });
        return turn(input, next);
      },
      adoptContinue: async input => {
        if (!this.history.has(input.message.item)) return null;
        emit(input, "running");
        emit(input, "completed", undefined, true);
        return { ok: true as const, done: Promise.resolve<RunOutcome>({ run: input.run, status: "completed", native: true }) };
      },
      steer: async () => ({ ok: false as const, code: "stale_run" as const }),
      interrupt: async ({ run }) => {
        this.interrupts.push(run);
        if (active === run && this.interruptEnds) this.finish?.("interrupted");
        return { ok: true as const };
      },
      resolveApproval: async () => ({ ok: false as const, code: "unknown_request" as const }),
      answer: async () => ({ ok: false as const, code: "stale_question" as const }),
      close: async () => {
        this.closes++;
        if (!active) return;
        const run = active;
        active = null;
        end?.({ run, status: "cancelled" });
      },
    };
  };
}

export interface PausedChild {
  fx: Fixture;
  clock: Clock;
  child: ChildRuntime;
  target: { bosund: Bosund; store: DaemonStore; identity: MachineIdentity };
  parent: { bosund: Bosund; store: DaemonStore };
  /** Takes the child's machine offline, and brings it back on the same database. */
  stopTarget(): Promise<void>;
  startTargetAgain(): Promise<void>;
  /** Stops the parent machine's daemon, and starts it again on the same database. */
  stopParent(): Promise<void>;
  startParent(): Promise<void>;
  thread: string;
  childThread: string;
  task: string;
  attempt: string;
  pauseRun: string;
  anchor?: string;
  parentStarts: StartRunInput[];
  /** The parent agent's own tool call. */
  tool(name: string, input: Record<string, unknown>): Promise<unknown>;
  /** A client command to the machine that runs the child. */
  call(command: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** A manual continue of the current pause. */
  resume(): Promise<Record<string, unknown>>;
  /**
   * Let the timer start the continue: unlike a client's command, it leaves the target free to take a cancel while the
   * start is in flight.
   */
  autoResume(): Promise<void>;
  /** The client's signed cancel for the exact attempt, to the parent writer. */
  cancel(): Promise<Record<string, unknown>>;
  /** The child's limit record. */
  limit(): ReturnType<typeof parseLimitRecord>;
  row(): ReturnType<Bosund["subtasks"]["journal"]["target"]>;
  /** The target's cancel is recorded and its acknowledgement is not sent. */
  held(): Promise<boolean>;
  /** The parent has the target's terminal acknowledgement. */
  released(state?: "cancelled" | "done"): Promise<void>;
  /** The stop is complete once the obligation is gone. */
  stopped(): Promise<void>;
  restart(): Promise<void>;
  cleanup(): Promise<void>;
}

export interface PausedChildOptions {
  /** Hold one finished parent turn before the task, and give its reply as `anchor`. */
  withAnchor?: boolean;
  runtime?: RuntimeAdapter["runtime"];
  openAdapter?: AdapterFactory;
  /** For the tests of reassign (§8.8): both machines take carried context, and the parent machine is a destination. */
  pauseActions?: boolean;
  /** What the parent machine's runtime does with a start; the default fake accepts it. */
  parentStart?: (input: StartRunInput) => StartRunResult | Promise<StartRunResult> | undefined;
  /** What the parent machine's native history answers about one message of a thread (§8.1 late receipts). */
  parentConfirms?: (item: string) => boolean;
  /** Each runtime the parent machine opens, with the sink it records through. */
  parentOpened?: (config: AdapterConfig) => void;
  /** The child's machine also publishes a second runtime, for a carry that stays on it. */
  secondTargetRuntime?: true;
  /** Every frame the relay receives and sends. */
  observeFrame?: (direction: "received" | "sent", text: string) => void;
}

export async function pausedChild(options: PausedChildOptions = {}): Promise<PausedChild> {
  const { withAnchor = false, runtime = "codex", openAdapter } = options;
  const fx = await fixture({ signedRelay: true, ...(options.observeFrame && { observeFrame: options.observeFrame }) });
  const clock = new Clock();
  const child = new ChildRuntime(clock);
  child.runtime = runtime;
  const startTarget = () => fx.bosund({
    machine: fx.peer, openAdapter: openAdapter ?? child.open, limitClock: clock, processProof: child.proof,
    taskMcp: { targets: () => [], cap: () => "read_only", admit: () => ({ state: "accepted", cap: "read_only" }) },
  });
  let target = await startTarget();
  let binding: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  /** The turns the parent machine's runtimes were asked to start. */
  const parentStarts: StartRunInput[] = [];
  const startParent = () => fx.bosund({
    ...(options.pauseActions && { limitClock: clock, processProof: child.proof }),
    taskMcp: {
      targets: () => [{
        device: fx.peer.device, name: "target", online: true, lastSeen: 1, taskOrchestrationV1: true,
        projects: [{ id: fx.project.id, name: "fixture" }],
        runtimes: [{ id: runtime, loggedIn: true, models: options.pauseActions ? ["test-model"] : [], limited: false },
          ...(options.secondTargetRuntime ? [{ id: "claude", loggedIn: true, models: ["test-model"], limited: false }] : [])],
        policy: "accept", ...(options.pauseActions && { pauseActions: true as const,
          defaultModels: { [runtime]: "test-model", ...(options.secondTargetRuntime && { claude: "test-model" }) } }),
      }, ...(options.pauseActions ? [{
        device: fx.machine.device, name: "parent", online: true, lastSeen: 1, taskOrchestrationV1: true as const,
        pauseActions: true as const, projects: [{ id: fx.project.id, name: "fixture" }],
        runtimes: [{ id: "claude", loggedIn: true, models: ["test-model"], limited: false }], policy: "accept" as const,
        defaultModels: { claude: "test-model" },
      }] : [])],
      cap: () => "auto",
      ...(options.pauseActions && { admit: () => ({ state: "accepted" as const, cap: "auto" as const }) }),
    },
    openAdapter: async (_info, config) => {
      binding ??= config.taskMcp;
      options.parentOpened?.(config);
      const adapter = await FakeRuntimeAdapter.open(config);
      const start = adapter.startRun.bind(adapter);
      return Object.assign(adapter, {
        route: { provider: "claude", model: null, mode: "full_access" as const },
        ...(options.parentConfirms && { confirmsMessage: async (item: string) => options.parentConfirms!(item) }),
        startRun: async (input: StartRunInput) => {
          parentStarts.push(input);
          return options.parentStart?.(input) ?? start(input);
        },
      });
    },
  });
  let parent = await startParent();
  const thread = await fx.createThread("claude", { mode: "auto" });
  let anchor: string | undefined;
  if (withAnchor) {
    await fx.client.call({ op: "send", thread, text: "before the task", delivery: "new" });
    const reply = await fx.client.waitFor(thread, item => item.kind === "assistant_message" && item.status === "completed");
    await fx.client.waitFor(thread, item => item.item === reply.run && item.status === "completed");
    anchor = reply.item;
  }
  await fx.client.call({ op: "send", thread, text: "hold parent", delivery: "new" });
  let calls = 0;
  const tool = async (name: string, input: Record<string, unknown>) => {
    const result = await binding!.call(name, input, ++calls, new AbortController().signal);
    return JSON.parse(result.content[0]!.text) as unknown;
  };
  const { task, attempt } = await tool("spawn_task", {
    target: fx.peer.device, project: fx.project.id, runtime, text: "hit limit",
  }) as { task: string; attempt: string };
  await until(() => target.bosund.subtasks.journal.target(attempt)?.state === "pending_policy", 3000, "task policy");
  const offered = target.bosund.subtasks.journal.target(attempt)!;
  const client = new TestClient(fx.client.keys, () => fx.relay.port!, fx.peer, fx.client.list, true);
  await client.connect();
  await client.call({
    op: "task_decide", task, attempt, request: offered.policyOffer!.data.request,
    spawnDigest: offered.policyOffer!.data.spawnDigest, decision: "accept",
  });
  await fx.client.waitFor(thread, item => item.item === task && item.data.state === "paused", "parent paused card");
  const childThread = offered.childThread!;
  const limit = () => parseLimitRecord(target.store.item(childThread, LIMIT_ITEM));
  const journal = () => target.bosund.subtasks.journal;
  const terminalAcks = () => journal().acks().filter(({ effect }) => effect.ack.attempt === attempt &&
    ["cancelled", "done", "failed"].includes(effect.ack.state));
  const context: PausedChild = {
    ...(anchor && { anchor }),
    fx, clock, child, thread, childThread, task, attempt, pauseRun: limit().run!, parentStarts,
    get target() { return target; },
    get parent() { return parent; },
    tool,
    call: command => client.call(command) as unknown as Promise<Record<string, unknown>>,
    resume: () => client.call({
      op: "limit_resume", thread: childThread, run: limit().run, pauseId: limit().data.pauseId, enabled: true,
      origin: "user", now: true,
    }) as unknown as Promise<Record<string, unknown>>,
    autoResume: async () => {
      await client.call({
        op: "limit_resume", thread: childThread, run: limit().run, pauseId: limit().data.pauseId, enabled: true,
        origin: "user",
      });
      clock.jumpTo(limit().data.resumeAt!);
    },
    cancel: () => fx.client.call({ op: "task_cancel", thread, task, attempt, origin: "user" }) as unknown as Promise<Record<string, unknown>>,
    limit,
    row: () => journal().target(attempt),
    held: async () => {
      await until(() => journal().target(attempt)?.cancellingAt !== undefined || journal().target(attempt)?.state === "cancelled",
        3000, "target journaled the cancel");
      await Bun.sleep(150);
      return terminalAcks().length === 0 && parent.bosund.subtasks.parent(task)?.state === "cancelling";
    },
    released: async (state = "cancelled") => {
      await until(() => parent.bosund.subtasks.journal.parent(attempt)?.state === state, 3000, "parent has the terminal ack");
    },
    stopped: () => until(() => !journal().stopRequested(attempt) && journal().openSubmissions(attempt).length === 0, 3000, "stop complete"),
    stopTarget: async () => {
      await target.bosund.stop();
      target.store.close();
    },
    startTargetAgain: async () => { target = await startTarget(); },
    stopParent: async () => {
      await parent.bosund.stop();
      parent.store.close();
    },
    startParent: async () => { parent = await startParent(); },
    restart: async () => {
      await target.bosund.stop();
      target.store.close();
      target = await startTarget();
    },
    cleanup: async () => {
      client.disconnect();
      await fx.cleanup();
    },
  };
  return context;
}
