import { ed25519PublicKey, recordHash } from "@bosun/crypto";
import {
  b64u, buildRecord, checkAppend, FakeAdapter, fromB64u, genesisHash, headerOf, openRecord,
  parseRecordEnvelope, ProtocolError, ThreadCursor,
  type OpenedRecord, type RecordBody, type RecordEnvelope, type ThreadKey, type WriterKeys,
} from "@bosun/protocol";
import { InProcessWire, type TextFrame } from "./wire.ts";

const relayId = "relay";
const clientId = "client";
type Head = { epoch: number; seq: number; hash: string };
type AppendResult =
  | { t: "appended"; epoch: number; seq: number }
  | { t: "rejected"; code: "seq_conflict" | "prev_mismatch" | "author_mismatch" | "not_writer" | "epoch_closed" | "epoch_mismatch" };
type Subscribe = { v: 0; t: "sub"; thread: string; epoch: number; after: number };
type PageEnd = { t: "page_end"; thread: string; epoch: number; after: number; more: boolean; count: number; head: Head | null };
type Socket = ReturnType<InProcessWire["connect"]>;
type Subscription = { epoch: number; after: number; live: boolean };

function genesis(): Head {
  return { epoch: 0, seq: 0, hash: b64u(genesisHash()) };
}

interface RelayThread {
  writer?: string;
  head?: Head;
  log: RecordEnvelope[];
  subscribers: Map<string, Subscription>;
}

class Relay {
  private readonly socket: Socket;
  private readonly threads = new Map<string, RelayThread>();
  readonly subscriptions: Subscribe[] = [];

  constructor(private readonly wire: InProcessWire, private readonly pageSize: number) {
    this.socket = wire.connect(relayId, (text, sender) => {
      const frame = JSON.parse(text);
      if (frame.t === "hello") {
        this.send(sender, { t: "welcome", device: sender });
        this.send(sender, { t: "mailbox_end", count: 0 });
      } else if (frame.t === "sub") {
        this.subscribe(sender, frame);
      } else {
        this.send(sender, this.append(sender, parseRecordEnvelope(frame)));
      }
    });
  }

  unsubscribe(sender: string): void {
    for (const thread of this.threads.values()) thread.subscribers.delete(sender);
  }

  subscriberCount(thread: string): number {
    return this.thread(thread).subscribers.size;
  }

  records(thread: string): readonly RecordEnvelope[] {
    return this.thread(thread).log;
  }

  private thread(id: string): RelayThread {
    const existing = this.threads.get(id);
    if (existing) return existing;
    const created: RelayThread = { log: [], subscribers: new Map() };
    this.threads.set(id, created);
    return created;
  }

  private send<T extends { t: string }>(sender: string, frame: T): void {
    this.socket.send(sender, JSON.stringify({ v: 0, ...frame }));
  }

  private subscribe(sender: string, frame: Subscribe): void {
    const thread = this.thread(frame.thread);
    this.subscriptions.push(frame);
    const subscription = { epoch: frame.epoch, after: frame.after, live: false };
    thread.subscribers.set(sender, subscription);

    const page = () => {
      if (thread.subscribers.get(sender) !== subscription) return;
      const { epoch, after } = subscription;
      const rows = thread.log.filter(record => record.epoch === epoch && record.seq > after).slice(0, this.pageSize);
      for (const row of rows) this.send(sender, row);
      subscription.after = rows.at(-1)?.seq ?? after;
      const head = thread.head ?? null;
      const more = !!head && (epoch < head.epoch || (epoch === head.epoch && subscription.after < head.seq));
      const boundary: PageEnd = { t: "page_end", thread: frame.thread, epoch, after, more, count: rows.length, head };
      this.send(sender, boundary);
      if (more) {
        if (head && epoch < head.epoch && rows.length < this.pageSize) {
          subscription.epoch++;
          subscription.after = 0;
        }
        this.wire.defer(page);
      } else {
        subscription.live = true;
      }
    };
    page();
  }

  private append(sender: string, record: RecordEnvelope): AppendResult {
    const thread = this.thread(record.thread);
    const head = thread.head ?? genesis();
    if (record.author !== sender) return { t: "rejected", code: "author_mismatch" };
    if (thread.writer && thread.writer !== sender) return { t: "rejected", code: "not_writer" };
    if (record.epoch < head.epoch) return { t: "rejected", code: "epoch_closed" };
    if (record.epoch > head.epoch + Number(!!thread.head)) return { t: "rejected", code: "epoch_mismatch" };
    const result = checkAppend({
      seq: head.epoch === record.epoch ? head.seq : 0, hash: fromB64u(head.hash),
    }, record);
    if (!result.ok) return { t: "rejected", code: result.code };

    const hash = b64u(recordHash(headerOf(record), fromB64u(record.ct), fromB64u(record.sig)));
    thread.writer = sender;
    thread.head = { epoch: record.epoch, seq: record.seq, hash };
    thread.log.push(record);
    for (const [subscriber, subscription] of thread.subscribers) {
      if (subscription.live) this.send(subscriber, record);
    }
    return { t: "appended", epoch: record.epoch, seq: record.seq };
  }
}

class FakeBosund {
  private readonly socket: Socket;
  private readonly writer: WriterKeys;
  private head = genesis();
  private nonce = 0;
  private readonly submitted: RecordEnvelope[] = [];
  private readonly script: Iterator<RecordBody>;
  readonly publicKey: Uint8Array;
  readonly results: AppendResult[] = [];

  constructor(wire: InProcessWire, readonly deviceId: string, readonly thread: string, readonly key: ThreadKey, fixtureSeed: number) {
    this.writer = { deviceId, signingSeed: new Uint8Array(32).fill(fixtureSeed) };
    this.publicKey = ed25519PublicKey(this.writer.signingSeed);
    this.script = FakeAdapter.simpleRun(thread).run();
    this.socket = wire.connect(deviceId, text => {
      const result = JSON.parse(text);
      if (result.t !== "appended" && result.t !== "rejected") return;
      const record = this.submitted.shift();
      if (!record) throw new Error("Unexpected append result");
      this.results.push(result);
      if (result.t === "appended") {
        const hash = b64u(recordHash(headerOf(record), fromB64u(record.ct), fromB64u(record.sig)));
        this.head = { epoch: result.epoch, seq: result.seq, hash };
      }
    });
    this.socket.send(relayId, JSON.stringify({ v: 0, t: "hello", device: deviceId }));
  }

  prepare(body: RecordBody, prev = fromB64u(this.head.hash), epoch = this.head.epoch) {
    const nonce = new Uint8Array(24);
    new DataView(nonce.buffer).setUint32(0, ++this.nonce);
    return buildRecord({
      thread: this.thread, epoch, seq: epoch === this.head.epoch ? this.head.seq + 1 : 1, prev,
      body, threadKey: this.key, writer: this.writer, nonce,
    });
  }

  snapshot(): RecordEnvelope {
    const { epoch, seq, hash } = this.head;
    return this.prepare({
      item: "snapshot", kind: "snapshot", status: "completed", ts: 100, data: {
        fromEpoch: epoch, upToSeq: seq, headHash: hash,
      },
    }, fromB64u(hash), epoch + 1).envelope;
  }

  publish(record: RecordEnvelope): void {
    if (!this.socket.send(relayId, JSON.stringify(record))) throw new Error("Relay unavailable");
    this.submitted.push(record);
  }

  next(): boolean {
    const step = this.script.next();
    if (step.done) return false;
    this.publish(this.prepare(step.value).envelope);
    return true;
  }
}

type Projection = {
  cursor: ThreadCursor;
  records: { seq: number; body: RecordBody }[];
  snapshot?: OpenedRecord & { supported: true };
};

class HeadlessClient {
  private socket: Socket | undefined;
  private readonly threads = new Map<string, Projection>();
  readonly alerts: { thread: string; seq: number; kind: "chain_break" | "invalid_record"; code?: string }[] = [];
  readonly pages: PageEnd[] = [];

  constructor(private readonly wire: InProcessWire, private readonly writers: readonly FakeBosund[]) {
    for (const writer of writers) {
      this.threads.set(writer.thread, { cursor: new ThreadCursor(0), records: [] });
    }
  }

  connect(): void {
    this.socket = this.wire.connect(clientId, text => this.receive(text));
    this.send({ t: "hello", device: clientId });
    for (const [thread, { cursor }] of this.threads) this.subscribe(thread, cursor.epoch, cursor.lastAppliedSeq);
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = undefined;
  }

  records(thread: string) {
    return this.threads.get(thread)!.records;
  }

  private send(fields: object): void {
    this.socket?.send(relayId, JSON.stringify({ v: 0, ...fields }));
  }

  private subscribe(thread: string, epoch: number, after: number): void {
    this.send({ t: "sub", thread, epoch, after });
  }

  private refetch(thread: string, state: Projection): void {
    const { snapshot } = state;
    state.cursor = snapshot ? ThreadCursor.fromSnapshot(snapshot) : new ThreadCursor(0);
    state.records = snapshot ? [{ seq: 1, body: snapshot.body }] : [];
    this.subscribe(thread, state.cursor.epoch, state.cursor.lastAppliedSeq);
  }

  private receive(text: string): void {
    const frame = JSON.parse(text);
    if (frame.t === "page_end") {
      this.pages.push(frame);
      return;
    }
    if (frame.t !== "rec") return;
    const { thread, seq } = frame;
    const state = this.threads.get(thread);
    const writer = this.writers.find(node => node.thread === thread);
    if (!state || !writer) throw new Error("Received an unsubscribed thread");

    try {
      const opened = openRecord(frame, {
        thread,
        writer: { deviceId: writer.deviceId, publicKey: writer.publicKey },
        threadKeys: key => key === writer.key.id ? writer.key.key : undefined,
      });
      const decision = state.cursor.classify(opened.envelope);
      switch (decision.action) {
        case "drop":
          break;
        case "fetch":
          this.subscribe(thread, state.cursor.epoch, decision.after);
          break;
        case "chain_break":
          this.alerts.push({ thread, seq, kind: "chain_break" });
          this.refetch(thread, state);
          break;
        case "enter_epoch": {
          const transition = state.cursor.enterEpoch(opened);
          if (!transition.entered) {
            this.subscribe(thread, transition.fetch.epoch, transition.fetch.after);
          } else if (opened.supported) {
            state.snapshot = opened;
            state.records = [{ seq, body: opened.body }];
          }
          break;
        }
        case "apply":
          state.cursor.applied(seq, opened.hash);
          if (opened.supported) state.records.push({ seq, body: opened.body });
          break;
        default:
          decision satisfies never;
      }
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      if (error.code === "chain_break") this.alerts.push({ thread, seq, kind: "chain_break" });
      else this.alerts.push({ thread, seq, kind: "invalid_record", code: error.code });
      this.refetch(thread, state);
    }
  }
}

export function createHarness({ pageSize = 200 } = {}) {
  const wire = new InProcessWire(id => relay.unsubscribe(id));
  const relay = new Relay(wire, pageSize);
  function makeWriter(seed: number): FakeBosund {
    return new FakeBosund(wire, `dev_${seed}`, `th_${seed}`, {
      id: `key_${seed}`, key: new Uint8Array(32).fill(100 + seed),
    }, seed);
  }
  const first = makeWriter(1);
  const second = makeWriter(2);
  const client = new HeadlessClient(wire, [first, second]);

  return {
    relay, first, second, client, wire,
    drain(rewrite?: (frame: TextFrame) => string | null): void {
      for (let delivered = 0; delivered < 1000; delivered++) {
        if (!wire.deliverNext(rewrite)) return;
      }
      throw new Error("Integration fixture produced too many frames");
    },
  };
}
