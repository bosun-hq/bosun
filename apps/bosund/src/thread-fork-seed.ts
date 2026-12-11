// The state of a fork's first-turn seed (protocol, *Thread fork*, seed delivery and settlement). One row says whether it
// is still to be sent, in flight, or unprovable; every settlement is one transaction.
import { forkSeedSettledItem, forkSeedUncertainItem, type RecordBody } from "@bosun/protocol";
import { base32 } from "@bosun/identity";
import type { DaemonStore, ForkSeedRow, NativeSession } from "./store.ts";
import type { ThreadWriter } from "./writer.ts";

const UNCERTAIN_TEXT = "无法确认第一轮是否已收到摘录。";
const SETTLED_TEXT = {
  delivered: "已确认第一轮收到了摘录。",
  resend: "将在新的会话里重新发送摘录。",
  without: "已选择不带摘录继续。",
} as const;

export type ForkSeedResolution = keyof typeof SETTLED_TEXT;

export interface ForkSeedHost {
  readonly thread: string;
  readonly store: DaemonStore;
  readonly writer: ThreadWriter;
  now(): number;
  log(message: string): void;
  /** Record that the session has no unresolved submission any more. Runs inside the settling transaction. */
  clearUncertainSession(): void;
  /** Commit the runtime switch whose context rode this attempt. Runs inside the settling transaction. */
  commitSwitch(): void;
}

export class ForkSeedState {
  constructor(private readonly host: ForkSeedHost) {}

  get row(): ForkSeedRow | null {
    return this.host.store.forkSeed(this.host.thread);
  }

  /** Attempted or uncertain: nothing else is dispatched, and the session cannot be replaced or switched. */
  get unsettled(): boolean {
    const row = this.row;
    return !!row && row.state !== "pending";
  }

  matches(item: string, run: string): boolean {
    const row = this.row;
    return !!row && row.item === item && row.run === run;
  }

  /** Whether the attempt's message is already recorded as delivered, which is a receipt on its own. */
  recorded(): boolean {
    const row = this.row;
    if (!row?.item) return false;
    const message = this.host.store.item(this.host.thread, row.item);
    return message?.status === "completed" && message.run === row.run;
  }

  /** Name a new submission. The caller writes it with the binding marks, in one durable transaction. */
  attempt(row: ForkSeedRow, item: string, run: string, session: string | null, combined: boolean): ForkSeedRow {
    const attempt = "fsa_" + base32(crypto.getRandomValues(new Uint8Array(16))).slice(0, 26);
    const next: ForkSeedRow = { sealed: row.sealed, state: "attempted", attempt, item, run, session, combined };
    this.host.store.setForkSeed(this.host.thread, next);
    return next;
  }

  /**
   * The receipt: delete the row, for this item and run only, with the message `completed`. `commit` writes whatever the
   * receipt writes, in the same transaction. A receipt after the row became uncertain also settles it as delivered.
   */
  consume(item: string, run: string, commit?: () => void): void {
    this.host.writer.atomic(() => {
      commit?.();
      const row = this.row;
      if (!row || !this.matches(item, run) || !this.recorded()) return;
      if (row.state === "uncertain") this.settled(row, "delivered");
      this.host.store.setForkSeed(this.host.thread, null);
      if (row.combined) this.host.commitSwitch();
      this.host.clearUncertainSession();
    }, true);
  }

  /** The runtime certainly did not take the attempt: back to pending. Runs inside the caller's transaction. */
  release(row: ForkSeedRow): void {
    this.host.store.setForkSeed(this.host.thread,
      { sealed: row.sealed, state: "pending", attempt: null, item: null, run: null, session: null, combined: false });
  }

  /**
   * Delivery is unprovable: the message's `waiting`/`unknown` version, the row and the notice commit together. `message`
   * writes that version when the message is still in flight.
   */
  uncertain(message?: () => void): void {
    this.host.writer.atomic(() => {
      const row = this.row;
      message?.();
      if (row?.state !== "attempted") return;
      this.host.store.setForkSeed(this.host.thread, { ...row, state: "uncertain" });
      this.host.writer.write({
        item: forkSeedUncertainItem(row.attempt!), kind: "notice", status: "completed", ts: this.host.now(),
        data: { code: "fork_seed_uncertain", level: "warning", attempt: row.attempt!, item: row.item!, text: UNCERTAIN_TEXT },
      });
    }, true);
    this.host.log(`fork seed uncertain thread=${this.host.thread}`);
  }

  /** The `fork_seed_settled` notice. Runs inside the settling transaction. */
  settled(row: ForkSeedRow, resolution: ForkSeedResolution): void {
    const notice: RecordBody = {
      item: forkSeedSettledItem(row.attempt!), kind: "notice", status: "completed", ts: this.host.now(),
      data: { code: "fork_seed_settled", level: "info", attempt: row.attempt!, item: row.item!, resolution,
        text: SETTLED_TEXT[resolution] },
    };
    this.host.writer.write(notice);
  }

  /** A retired session is never resumed: a fresh, uninitialized reservation takes its place. */
  static freshReservation(binding: NativeSession): NativeSession {
    return {
      native: crypto.randomUUID(), account: binding.account, state: binding.state, model: binding.model, position: null,
      turns: 0, initialized: false,
      ...(binding.billing !== undefined && { billing: binding.billing }),
      ...(binding.billingPending && { billingPending: true }),
    };
  }
}
