import { expect, test } from "bun:test";
import { buildThreadMeta } from "@bosun/identity";
import { b64u, buildRecord, fromB64u, type RecordEnvelope } from "@bosun/protocol";
import { fixture, relayUrl, until, type Fixture } from "../../apps/bosund/src/testing/e2e";
import { LiveSession } from "../../apps/client/src/data/live-session";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import { comparePosition, type DataEvent, type Position } from "../../apps/client/src/data/types";
import { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
type Header = NonNullable<Batch["threads"]>[number];
type Row = NonNullable<Batch["records"]>[number];
type Cursor = NonNullable<Batch["cursors"]>[number];

class Projection implements ProjectionStore {
  private readonly headers = new Map<string, Header>();
  private readonly records = new Map<string, Row>();
  private readonly heads = new Map<string, Cursor>();
  beforeTimeline?: () => Promise<void>;

  async applyProjection(batch: Batch) {
    for (const header of batch.threads ?? []) this.headers.set(header.id, header);
    for (const row of batch.records ?? []) this.records.set(JSON.stringify([row.threadId, row.itemId]), row);
    for (const cursor of batch.cursors ?? []) this.heads.set(cursor.threadId, cursor);
  }

  head(thread: string) { return this.heads.get(thread); }
  async listThreads() { return [...this.headers.values()]; }
  async threadState(thread: string) { return { cursors: [this.head(thread)].filter(Boolean) }; }
  async timeline(thread: string, before: Position | null, limit: number) {
    await this.beforeTimeline?.();
    return [...this.records.values()].filter(row => row.threadId === thread)
      .filter(row => !before || comparePosition(row, before) < 0)
      .sort((a, b) => comparePosition(b, a)).slice(0, limit);
  }
  async timelineAfter() { return []; }
  async timelineAround() { return null; }
  async search() { return []; }
  async searchThread() { return []; }
}

function client(f: Fixture, store: Projection, openSocket?: (url: string) => WebSocket,
  beforeRemember?: () => Promise<void>, beforeComplete?: () => Promise<void>, initiallyFrozen = false) {
  const { sign, box } = f.client.keys;
  const keys = new Map([["device-signing-key", b64u(sign.seed)], ["device-encryption-key", b64u(box.secretKey)]]);
  let settings: string | null = null;
  let recoveryRequired = initiallyFrozen;
  const acceptFrame = testFrameReplayStore();
  const url = relayUrl(f.relay.port!);
  return async () => {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return keys.get(slot) ?? null; },
        async set(slot, value) { keys.set(slot, value); },
      },
      localStore: {
        async getSetting() { return settings; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { settings = value; },
      },
    });
    return new LiveSession({ identity, store, url, allowInsecureLoopback: true,
      minRetryMs: 10, maxRetryMs: 50, ...(openSocket && { openSocket }),
      recovery: { required: recoveryRequired, async remember() {
        await beforeRemember?.();
        recoveryRequired = true;
      }, async complete() {
        await beforeComplete?.();
        recoveryRequired = false;
      } } });
  };
}

const target = (f: Fixture) => ({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });

test("cold offline startup and catch-up survive a relay redeploy with a daemon restart mid-turn", async () => {
  const f = await fixture({ signedRelay: true });
  f.client.disconnect();
  const disk = new Projection();
  const open = client(f, disk);
  let live: LiveSession | undefined;
  try {
    const first = await f.bosund();
    live = await open();
    live.start();
    const source = live.source;
    await until(() => source.connection() === "connected", 3000, "signed client connected");
    const older = await source.createThread(target(f));
    await until(() => Boolean(disk.head(older)), 3000, "first thread cached");
    const thread = await source.createThread(target(f));
    await until(() => Boolean(disk.head(thread)), 3000, "second thread cached");

    const text = "hold private-fixture-catch-up";
    await source.sendMessage(thread, text);
    let run: string | null = null;
    const unsubscribe = source.subscribe(event => {
      if (event.type === "turn" && event.threadId === thread) run = event.run;
    });
    // The turn may already have reached the projection by the time the command result arrives.
    run = (await source.thread(thread)).run;
    await until(() => run !== null, 3000, "active turn projected");
    unsubscribe();
    const activeRun = run!;
    // The client may see the run before the progress record written with it.
    const startingSeq = first.store.lastEnvelope(thread)!.seq;
    await until(() => disk.head(thread)?.seq === startingSeq && first.store.uplink(thread).seq === startingSeq,
      3000, "starting head acknowledged and cached");
    const before = disk.head(thread)!;
    const originalIndex = (await source.threads()).map(({ id, title, messageCount, updatedAt }) =>
      ({ id, title, messageCount, updatedAt }));
    expect(originalIndex.map(row => [row.id, row.title, row.messageCount])).toEqual([
      [thread, text, 1], [older, "新线程", 0],
    ]);

    const events: DataEvent[] = [];
    let localHead = before.seq;
    let relayBeforePublish = -1;
    await f.restartRelay(async () => {
      await until(() => source.connection() === "reconnecting" && !first.bosund.relayConnected, 3000, "both peers offline");
      expect(await f.adapters[0]!.steer({ expectedRun: activeRun,
        message: { item: "itm_offline", text: "offline runtime output", origin: "user", from: f.client.keys.device } }))
        .toEqual({ ok: true });
      await until(() => first.store.items(thread, "assistant_message").length === 1, 3000, "durable local reply");
      expect(disk.head(thread)).toEqual(before);
      await first.bosund.stop();
      expect(first.store.item(thread, activeRun)?.status).toBe("cancelled");
      localHead = first.store.lastEnvelope(thread)!.seq;
      expect(localHead).toBeGreaterThan(before.seq);
      expect(first.store.uplink(thread).seq).toBe(before.seq);
      first.store.close();

      const second = await f.bosund({ waitForSync: false });
      expect(second.bosund.relayConnected).toBe(false);
      expect(second.store.lastEnvelope(thread)?.seq).toBe(localHead);
      expect(second.store.item(thread, activeRun)?.status).toBe("cancelled");
      relayBeforePublish = second.store.uplink(thread).seq;

      live!.stop();
      live = await open();
      expect(live.source.connection()).toBe("offline");
      expect((await live.source.threads()).map(({ id, title, messageCount, updatedAt }) =>
        ({ id, title, messageCount, updatedAt }))).toEqual(originalIndex);
      expect((await live.source.timeline(thread, 10)).map(row => row.item.kind)).toEqual(["user"]);
      live.source.subscribe(event => events.push(event));
      live.start();
    });

    expect(relayBeforePublish).toBe(before.seq);
    const seen = (event: DataEvent) => event.type === "item" && event.threadId === thread &&
      event.item.kind === "assistant" && event.item.md === "steered: offline runtime output";
    await until(() => disk.head(thread)?.seq === localHead && live!.source.connection() === "connected", 3000, "durable tail applied");
    const relayHead = f.relay.store.head(thread, f.account)!;
    expect(disk.head(thread)).toMatchObject({ epoch: relayHead.epoch, seq: relayHead.seq, headHash: b64u(relayHead.hash) });
    expect(events.filter(seen)).toHaveLength(1);
    expect(events.some(event => event.type === "delta")).toBe(false);
    expect((await live.source.thread(thread)).run).toBeNull();
    expect(f.logs.join("\n")).not.toContain(text);
    expect(f.logs.join("\n")).not.toContain("offline runtime output");
  } finally {
    live?.stop();
    await f.cleanup();
  }
}, 15_000);

test.each(["next", "live replay", "catch-up replay"] as const)("%s requires a valid writer signature to prove a chain break", async (kind) => {
  const f = await fixture({ signedRelay: true });
  f.client.disconnect();
  const disk = new Projection();
  let thread: string | undefined;
  let evidence: RecordEnvelope | undefined;
  let replacement: RecordEnvelope | undefined;
  let substituted = false;
  let socket: WebSocket | undefined;
  let sockets = 0;
  const paged = new Set<string>();
  const beforePageEnd = kind === "catch-up replay";
  const saved = Promise.withResolvers<void>();
  let saving = false;
  let clearAttempts = 0;
  const deliver = (next: WebSocket, envelope: RecordEnvelope) =>
    next.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(envelope) }));
  const open = client(f, disk, url => {
    const next = socket = new WebSocket(url);
    sockets++;
    next.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.t === "rec" && msg.thread === thread && replacement) {
        const record = replacement;
        replacement = undefined;
        substituted = true;
        event.stopImmediatePropagation();
        deliver(next, record);
        return;
      }
      if (msg.t !== "page_end" || msg.more) return;
      paged.add(msg.thread);
      if (msg.thread !== thread) return;
      const record = evidence;
      if (record && beforePageEnd) deliver(next, record);
      else if (record) queueMicrotask(() => deliver(next, record));
    });
    return next;
  }, async () => {
    saving = true;
    await saved.promise;
  }, async () => {
    if (++clearAttempts === 1) throw new Error("fixture lost the flag-clear commit");
  });
  let live: LiveSession | undefined;
  try {
    const daemon = await f.bosund();
    live = await open();
    let source = live.source;
    const states: string[] = [];
    source.subscribe(event => { if (event.type === "connection") states.push(event.state); });
    live.start();
    await until(() => source.connection() === "connected", 3000, "signed client connected");
    thread = await source.createThread(target(f));
    await until(() => paged.has(thread!) && Boolean(disk.head(thread!)), 3000, "verified starting head");
    const head = disk.head(thread)!;
    const original = daemon.store.lastEnvelope(thread)!;
    const signed = buildRecord({
      thread, epoch: head.epoch, seq: head.seq + (kind === "next" ? 1 : 0),
      prev: kind === "next" ? new Uint8Array(32).fill(42) : fromB64u(original.prev),
      threadKey: daemon.identity.threadKey(thread),
      writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed },
      body: { item: "itm_competing", kind: "notice", status: "completed", ts: 1, data: { text: "unapplied" } },
    }).envelope;
    if (beforePageEnd) {
      evidence = original;
      socket!.close(4001);
      await until(() => sockets >= 3, 3000, "same-head duplicate remains a paging failure");
      expect(states).not.toContain("needs_recovery");
    }
    const firstAttempt = sockets;
    evidence = { ...signed, sig: b64u(new Uint8Array(64)) };
    if (!beforePageEnd) deliver(socket!, evidence);
    await until(() => sockets >= firstAttempt + 2, 3000, "two invalid records rejected without a recovery alert");
    expect(states).not.toContain("needs_recovery");
    expect(disk.head(thread)).toEqual(head);

    evidence = signed;
    if (beforePageEnd) {
      // Use a cold projection to delay native hydration after the signature has
      // been verified. A retry starts before the old socket's evidence returns.
      live.stop();
      const hydration = Promise.withResolvers<void>();
      let hydrating = false;
      disk.beforeTimeline = async () => {
        hydrating = true;
        await hydration.promise;
      };
      live = await open();
      source = live.source;
      source.subscribe(event => { if (event.type === "connection") states.push(event.state); });
      live.start();
      try {
        await until(() => hydrating, 3000, "signed replay waiting for projection hydration");
        const beforeDrop = sockets;
        socket!.close(4001);
        await until(() => sockets > beforeDrop, 3000, "retry opened after evidence socket closed");
      } finally {
        delete disk.beforeTimeline;
        hydration.resolve();
      }
    }
    await until(() => saving, 3000, "persisting the account recovery flag");
    live.start();
    expect(source.connection()).toBe("offline");
    expect(states).not.toContain("needs_recovery");
    saved.resolve();
    await until(() => source.connection() === "needs_recovery", 3000, "verified competing history paused");
    expect(states.filter(state => state === "needs_recovery")).toHaveLength(1);
    expect(disk.head(thread)).toEqual(head);
    expect((await source.timeline(thread, 10)).every(row => row.item.id !== "itm_competing")).toBe(true);
    await expect(source.sendMessage(thread, "refused after verification failure")).rejects.toThrow();

    const lastAttempts = sockets;
    live.stop();
    evidence = undefined;
    live = await open();
    live.start();
    expect(live.source.connection()).toBe("needs_recovery");
    expect(sockets).toBe(lastAttempts);
    expect((await live.source.threads()).map(row => row.id)).toContain(thread);

    replacement = buildRecord({
      thread, epoch: head.epoch, seq: head.seq, prev: fromB64u(original.prev),
      threadKey: daemon.identity.threadKey(thread),
      writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed },
      body: { item: "itm_wrong_anchor", kind: "notice", status: "completed", ts: 1, data: { text: "wrong anchor" } },
    }).envelope;
    await live.source.retryVerifiedHistory!();
    await until(() => substituted && live?.source.connection() === "needs_recovery",
      3000, "a different signed record cannot clear recovery");
    expect(clearAttempts).toBe(0);
    expect(disk.head(thread)).toEqual(head);

    await live.source.retryVerifiedHistory!();
    await until(() => clearAttempts === 1 && live?.source.connection() === "needs_recovery",
      3000, "verified retry cannot connect when the flag write fails");
    expect(disk.head(thread)).toEqual(head);

    live.stop();
    live = await open();
    live.start();
    expect(live.source.connection()).toBe("needs_recovery");
    await live.source.retryVerifiedHistory!();
    await until(() => live?.source.connection() === "connected", 3000, "signed head reverified after restart");
    expect(clearAttempts).toBe(2);
    await live.source.sendMessage(thread, "restored verified history");
    await until(() => !!disk.head(thread!) && disk.head(thread!)!.seq > head.seq, 3000, "writer continued the original chain");

    live.stop();
    live = await open();
    live.start();
    await until(() => live?.source.connection() === "connected", 3000, "successful recovery cleared the durable freeze");
  } finally {
    saved.resolve();
    live?.stop();
    await f.cleanup();
  }
}, 12_000);

test("saved anchors complete across suspension before normal metadata recovery starts", async () => {
  const f = await fixture({ signedRelay: true });
  const metadata = Promise.withResolvers<null>();
  const freeze = Promise.withResolvers<void>();
  const clear = Promise.withResolvers<void>();
  let remembering = false;
  let clearing = false;
  let inspectedMetadata = false;
  let projectedMetadata = false;
  class MetadataProjection extends Projection {
    pauseMetadata = false;
    override async applyProjection(batch: Batch) {
      if (batch.metaEnvelopes?.length) projectedMetadata = true;
      await super.applyProjection(batch);
    }
    async getSetting(_account: string, key: string) {
      if (!this.pauseMetadata || !key.startsWith("meta.resume.v0:")) return null;
      inspectedMetadata = true;
      return metadata.promise;
    }
  }
  const disk = new MetadataProjection();
  const sockets: { outgoing: Record<string, unknown>[]; incoming: Record<string, unknown>[] }[] = [];
  let live: LiveSession | undefined;
  try {
    await f.bosund();
    const first = await f.createThread();
    const second = await f.createThread();
    const { keys: author, list, keyrings } = f.client;
    const unrelated = buildThreadMeta({
      field: "title", value: "live metadata during record recovery", hlc: { dev: author.device, wall: Date.now(), n: 0 },
    }, { list, author, keyring: keyrings.get(first)!, headEpoch: 0 });
    live = await client(f, disk)();
    live.start();
    await until(() => !!disk.head(first) && !!disk.head(second), 3000, "both saved record cursors");
    live.stop();
    disk.pauseMetadata = true;

    live = await client(f, disk, url => {
      const wire = { outgoing: [] as Record<string, unknown>[], incoming: [] as Record<string, unknown>[] };
      sockets.push(wire);
      const socket = new WebSocket(url);
      const send = socket.send.bind(socket);
      socket.send = raw => {
        wire.outgoing.push(JSON.parse(String(raw)));
        send(raw);
      };
      socket.addEventListener("message", event => {
        const message = JSON.parse(String(event.data));
        wire.incoming.push(message);
        if (sockets.length === 1 && message.t === "page_end" && message.thread === first && !message.more) {
          // Legacy subscribers can still receive a live edit after their final record page.
          queueMicrotask(() => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(unrelated) })));
        }
      });
      return socket;
    }, async () => {
      remembering = true;
      await freeze.promise;
    }, async () => {
      clearing = true;
      await clear.promise;
    }, true)();
    live.start();
    const retry = live.source.retryVerifiedHistory!();
    await until(() => remembering);
    expect(sockets).toHaveLength(0);
    freeze.resolve();
    await retry;
    await until(() => clearing, 3000, "verified recovery reaches the durable clear commit");
    expect(live.source.connection()).toBe("connecting");
    expect(inspectedMetadata).toBe(false);
    expect(projectedMetadata).toBe(false);
    expect(sockets).toHaveLength(1);
    const { outgoing, incoming } = sockets[0]!;
    expect(incoming).toContainEqual({ ...unrelated });
    for (const thread of [first, second]) {
      const saved = disk.head(thread)!;
      const subs = outgoing.filter(message => message.t === "sub" && message.thread === thread);
      expect(subs).toEqual([{ v: 0, t: "sub", thread, epoch: saved.epoch, after: saved.seq - 1 }]);
      expect(incoming.filter(message => message.t === "rec" && message.thread === thread))
        .toEqual([expect.objectContaining({ epoch: saved.epoch, seq: saved.seq })]);
      expect(incoming.some(message => message.t === "page_end" && message.thread === thread && message.more === false)).toBe(true);
    }
    await expect(live.source.sendMessage(first, "still frozen")).rejects.toThrow();
    expect(outgoing.some(message => ["cmd", "meta", "device_direct", "meta_page_ack"].includes(String(message.t)))).toBe(false);

    live.setRelayForeground(false);
    expect(live.source.connection()).toBe("offline");
    live.setRelayForeground(true);
    expect(sockets).toHaveLength(1);
    clear.resolve();
    await until(() => sockets.length === 2 && inspectedMetadata, 3000, "normal re-subscription after persisted recovery");
    metadata.resolve(null);
    await until(() => [first, second].every(thread =>
      sockets[1]?.incoming.some(message => message.t === "meta_live" && message.thread === thread)),
    3000, "metadata handoff resumes after record recovery");
    expect(live.source.connection()).toBe("connected");
  } finally {
    freeze.resolve();
    clear.resolve();
    metadata.resolve(null);
    live?.stop();
    await f.cleanup();
  }
}, 12_000);
