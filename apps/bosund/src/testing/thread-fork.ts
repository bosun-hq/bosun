// Test fixture for thread fork: a signed-relay daemon with a scripted native runtime whose delivery of a
// receipt-required turn each test chooses.
import { spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Failure, RecordBody } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import type { AdapterConfig, StartRunInput, StartRunResult } from "../adapters/types.ts";
import type { Bosund } from "../bosund.ts";
import type { RelayMessage } from "../relay-client.ts";
import type { DaemonStore } from "../store.ts";
import type { AdapterFactory } from "../thread.ts";
import { setThreadForkEnabled, THREAD_FORK_ENABLED } from "../thread-fork-switch.ts";
import { fixture, until, type Fixture } from "./e2e.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { RUNTIME_ROWS } from "./profile-harness.ts";

/**
 * What the runtime does with a submission. `accept` delivers it; `silent` takes it and never answers (the daemon is then
 * killed); `record` writes the delivered message but never answers; `refuse` and `unknown` fail the start with that
 * delivery; `lost` is a transport loss that still reports a started run.
 */
export type Delivery = "accept" | "silent" | "record" | "refuse" | "unknown" | "lost";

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
  private readonly hung: (() => void)[] = [];

  /** End every submission that was left unanswered. A daemon cannot stop while one is in flight. */
  release(): void {
    for (const answer of this.hung.splice(0)) answer();
  }

  hang(): Promise<StartRunResult> {
    return new Promise(resolve => this.hung.push(() => resolve({ ok: false, code: "closed", delivery: "unknown" })));
  }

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
        if (delivery === "silent") return native.hang();
        if (delivery === "lost") {
          return { ok: true, delivery: "unknown", done: Promise.resolve({ run: input.run, status: "failed" as const }) };
        }
        const result = await super.startRun(input);
        if (delivery === "record") {
          if (result.ok) await result.done;
          return native.hang();
        }
        if (native.acknowledges) config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        return result;
      }
    }
    const adapter = new Scripted({ ...config, resume: session });
    Object.defineProperty(adapter, "runtime", { value: info.runtime });
    // DSH and the Antigravity CLI have no read-only confirmation.
    return info.runtime === "dsh" ? adapter : Object.assign(adapter, {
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
  /** Start another daemon on the store exactly as it is now, as after this one was killed. */
  crash(): Promise<Daemon>;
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
  const discovery: DiscoveryInventory = {
    refreshRuntimes: async () => RUNTIME_ROWS, inventory: () => RUNTIME_ROWS, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "test-account",
  };
  const start = (extra: Options = {}) =>
    fx.bosund({ openAdapter: native.open, discovery: { name: "Fixture", inventory: discovery }, ...options, ...extra });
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
    async crash() {
      // The kill: nothing more is uploaded, and what the store holds now is what the next daemon finds. The old daemon
      // is then torn down in full, so that none of its timers outlives it, and what that wrote is thrown away.
      (daemon.bosund as unknown as { relay?: { stop(): void } }).relay?.stop();
      const path = join(fx.dir, "state.db");
      const snapshot = join(fx.dir, "killed.db");
      const version = daemon.store.log.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
      daemon.store.log.db.run(`VACUUM INTO '${snapshot}'`);
      native.release();
      await daemon.bosund.stop();
      daemon.store.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
      renameSync(snapshot, path);
      chmodSync(path, 0o600);
      const restored = new Database(path);
      try { restored.run(`PRAGMA user_version = ${version}`); } finally { restored.close(); }
      fx.client.disconnect();
      await fx.client.connect();
      daemon = await start();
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
      native.release();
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

