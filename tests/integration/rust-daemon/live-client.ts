// The desktop and mobile client without its windows, as one device of the fixture's account.
import { b64u } from "@bosun/protocol";
import type { DeviceIdentity } from "@bosun/identity";
import { LiveSession } from "../../../apps/client/src/data/live-session.ts";
import type { ProjectionStore } from "../../../apps/client/src/data/record-projection.ts";
import { comparePosition } from "../../../apps/client/src/data/types.ts";
import { ClientIdentity } from "../../../apps/client/src/identity";
import { testFrameReplayStore } from "../../../packages/identity/src/frame-replay.fixture.ts";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
type Row = NonNullable<Batch["records"]>[number];

export async function liveClient(keys: DeviceIdentity, account: string, url: string) {
  const rows = new Map<string, Row>();
  const cursors = new Map<string, NonNullable<Batch["cursors"]>[number]>();
  const headers = new Map<string, NonNullable<Batch["threads"]>[number]>();
  const proofs = new Map<string, NonNullable<Batch["metaEnvelopes"]>[number]>();
  const of = (thread: string) => [...rows.values()].filter(row => row.threadId === thread).sort((a, b) => comparePosition(b, a));
  const store: ProjectionStore = {
    async applyProjection(batch) {
      if (batch.historyStage) throw new Error("not supported here");
      for (const row of batch.records ?? []) rows.set(`${row.threadId}/${row.itemId}`, row);
      for (const cursor of batch.cursors ?? []) cursors.set(`${cursor.threadId}/${cursor.epoch}`, cursor);
      for (const header of batch.threads ?? []) headers.set(header.id, header);
      for (const proof of batch.metaEnvelopes ?? []) proofs.set(proof.sig, proof);
    },
    async listThreads() { return [...headers.values()]; },
    async threadState(thread, withProofs = false) {
      return { cursors: [...cursors.values()].filter(cursor => cursor.threadId === thread),
        ...(withProofs && { metaEnvelopes: [...proofs.values()].filter(proof => proof.thread === thread), searchArchive: null }) };
    },
    async timeline(thread, before, limit) { return of(thread).filter(row => !before || comparePosition(row, before) < 0).slice(0, limit); },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
    async threadDeletionState() { return { after: 0, tombstones: [] }; },
    async commitThreadDeletions() { throw new Error("Unexpected tombstone"); },
  };
  const slots = new Map([["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)]]);
  const settings = new Map<string, string>();
  const acceptFrame = testFrameReplayStore();
  const identity = await ClientIdentity.load({ devJoin: { enabled: true, account },
    secureStore: { async get(key) { return slots.get(key) ?? null; }, async set(key, value) { slots.set(key, value); } },
    localStore: {
      async getSetting(id, key) { return settings.get(`${id}:${key}`) ?? null; },
      async setSetting(id, key, value) { if (value === null) settings.delete(`${id}:${key}`); else settings.set(`${id}:${key}`, value); },
      async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
    },
  });
  const issues: string[] = [];
  const received: Record<string, unknown>[] = [];
  const live = new LiveSession({ identity, store, url, allowInsecureLoopback: true, bootstrapSnapshots: true, maxEagerFollowThreads: 100,
    onIssue: issue => issues.push(JSON.stringify(issue)),
    openSocket: address => {
      const socket = new WebSocket(address);
      socket.addEventListener("message", event => received.push(JSON.parse(String(event.data))));
      return socket;
    } });
  live.start();
  return {
    live, issues,
    /** Items in the order in which they first appeared. */
    items: (thread: string) => of(thread).reverse().map(row => row.item),
    records: (thread: string) => received.filter(message => message.t === "rec" && message.thread === thread),
    stop: () => live.stop(),
  };
}
