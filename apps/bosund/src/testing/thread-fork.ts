// Test fixture for thread fork: a signed-relay daemon with a scripted native runtime whose delivery of a
// receipt-required turn each test chooses.
import { spyOn } from "bun:test";
import type { Failure, RecordBody } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import type { AdapterConfig, StartRunInput, StartRunResult } from "../adapters/types.ts";
import type { Bosund } from "../bosund.ts";
import type { RelayMessage } from "../relay-client.ts";
import type { DaemonStore } from "../store.ts";
import type { AdapterFactory } from "../thread.ts";
import { setThreadForkEnabled, THREAD_FORK_ENABLED } from "../thread-fork-switch.ts";
import { fixture, until, type Fixture } from "./e2e.ts";

/**
 * What the runtime does with a submission. `accept` delivers it; `silent` accepts it without writing anything (a daemon
 * killed before the receipt); `refuse` and `unknown` fail the start with that delivery; `lost` is a transport loss that
 * still reports a started run.
 */
export type Delivery = "accept" | "silent" | "refuse" | "unknown" | "lost";

export class ForkNative {
  readonly starts: { thread: string; input: StartRunInput; session: string }[] = [];
  readonly opens: { thread: string; config: AdapterConfig }[] = [];
  readonly next: Delivery[] = [];
  /** The answer of the read-only confirmation after a restart. */
  confirms: boolean | "error" = false;
  readonly confirmations: { item: string; session: string | undefined }[] = [];
  cap: "approval_required" | "auto_edit" | "full_access" = "full_access";
  /** Off to stand in for a runtime whose receipt is only the recorded message. */
  acknowledges = true;

  readonly open: AdapterFactory = Object.assign(async (info: { thread: string; runtime: string }, config: AdapterConfig) => {
    this.opens.push({ thread: info.thread, config });
    const native = this;
    const session = config.resume ?? config.freshSession ?? `session-${this.opens.length}`;
    class Scripted extends FakeRuntimeAdapter {
      override async startRun(input: StartRunInput): Promise<StartRunResult> {
        native.starts.push({ thread: info.thread, input, session });
        const delivery = native.next.shift() ?? "accept";
        const failure = (kind: "validation_error" | "transport_error"): Failure => ({ class: kind, retryable: false, message: "scripted" });
        if (delivery === "refuse") return { ok: false, code: "runtime_error", failure: failure("validation_error"), delivery: "refused" };
        config.sink.nativeThread?.(session);
        this.nativeThreadId = session;
        if (delivery === "unknown") return { ok: false, code: "runtime_error", failure: failure("transport_error"), delivery: "unknown" };
        if (delivery === "silent") return new Promise<StartRunResult>(() => {});
        if (delivery === "lost") {
          return { ok: true, delivery: "unknown", done: Promise.resolve({ run: input.run, status: "failed" as const }) };
        }
        const result = await super.startRun(input);
        if (native.acknowledges) config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        return result;
      }
    }
    const adapter = new Scripted({ ...config, resume: session });
    Object.defineProperty(adapter, "runtime", { value: info.runtime });
    return Object.assign(adapter, {
      confirmsMessage: async (item: string) => {
        this.confirmations.push({ item, session: config.resume });
        if (this.confirms === "error") throw new Error("scripted confirmation failure");
        return this.confirms;
      },
    });
  }, { permissionModeCap: () => this.cap, creationModeCap: () => this.cap });
}

type Daemon = Awaited<ReturnType<Fixture["bosund"]>>;
type Options = NonNullable<Parameters<Fixture["bosund"]>[0]>;

export interface ForkFixture {
  fx: Fixture;
  native: ForkNative;
  daemon: Daemon;
  /** Stop the daemon and start another on the same store and relay. */
  restart(options?: Options): Promise<Daemon>;
  /** Send `text` and wait for the turn to end. Returns the item ids of the message and the reply, and the run. */
  turn(thread: string, text: string): Promise<{ message: string; reply: string; run: string }>;
  /** A `thread_fork` command body for a new destination. */
  fork(source: string, item: string, extra?: Record<string, unknown>): { op: string; thread: string; nonce: string } & Record<string, unknown>;
  cleanup(): Promise<void>;
}

export async function forkFixture(options: Options = {}): Promise<ForkFixture> {
  setThreadForkEnabled(true);
  const fx = await fixture({ signedRelay: true });
  const native = new ForkNative();
  const start = (extra: Options = {}) => fx.bosund({ openAdapter: native.open, ...options, ...extra });
  let daemon = await start();
  const self: ForkFixture = {
    fx, native,
    get daemon() { return daemon; },
    async restart(extra = {}) {
      await daemon.bosund.stop();
      daemon.store.close();
      fx.client.disconnect();
      await fx.client.connect();
      daemon = await start(extra);
      return daemon;
    },
    async turn(thread, text) {
      const seen = new Set(fx.client.items(thread).map(item => item.item));
      const result = await fx.client.call({ op: "send", thread, text, delivery: "new" });
      if (result.outcome !== "accepted") throw new Error(`send ${result.outcome}:${result.reason}`);
      const reply = await fx.client.waitFor(thread, body => body.kind === "assistant_message" && body.status === "completed" && !seen.has(body.item), "reply");
      await fx.client.waitFor(thread, body => body.item === reply.run && body.status === "completed", "run end");
      return { message: result.item!, reply: reply.item, run: reply.run! };
    },
    fork(source, item, extra = {}) {
      const { thread, nonce } = fx.newThread();
      return { op: "thread_fork", thread, nonce, sourceThread: source, item, expectedRuntimeEpoch: 0, method: "context",
        mode: "approval_required", ...extra };
    },
    async cleanup() {
      await fx.cleanup();
      setThreadForkEnabled(THREAD_FORK_ENABLED);
    },
  };
  return self;
}

/** The latest version of an item in the writer's own store. */
export const stored = (store: DaemonStore, thread: string, item: string): RecordBody | null => store.item(thread, item);

/** Hold this daemon's relay self-grant acknowledgments, so that a preparation stays between prepare and genesis. */
export function holdSelfGrant(bosund: Bosund, thread: string, device: string) {
  const receiver = bosund as unknown as { onMessage(message: RelayMessage): void };
  const receive = receiver.onMessage.bind(receiver);
  const held: RelayMessage[] = [];
  const spy = spyOn(receiver, "onMessage").mockImplementation(message => {
    if (message.t === "granted" && message.scope === thread && message.to === device) held.push(message);
    else receive(message);
  });
  return {
    reached: () => until(() => held.length > 0, 3000, "self-grant held"),
    release() {
      spy.mockRestore();
      for (const message of held) receive(message);
    },
    drop() { spy.mockRestore(); },
  };
}

