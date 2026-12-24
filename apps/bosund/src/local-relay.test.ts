import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevice } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import {
  BLOB_TICKET_TTL_MS, createLocalPeerVerifier, LocalEncryptedBlobStore, LocalRelayBroker,
  PEER_CODESIGN_CACHE_MAX, PEER_CODESIGN_CACHE_TTL_MS,
} from "./local-relay.ts";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function blobId(): string {
  return b64u(crypto.getRandomValues(new Uint8Array(32)));
}

test("LocalEncryptedBlobStore sweeps expired upload and read tickets on access and periodically", async () => {
  expect(BLOB_TICKET_TTL_MS).toBe(5 * 60_000);
  const home = tempDir("bosun-blob-ttl-");
  let clock = 1_700_000_000_000;
  const store = new LocalEncryptedBlobStore(home, () => clock, { ticketTtlMs: 1_000, sweepIntervalMs: 40 });
  try {
    const id1 = blobId();
    const res1 = store.reserve(id1, 1024);
    if (res1.exists) throw new Error("expected new reservation");
    store.putChunk(id1, res1.ticket, 0, new Uint8Array(512).fill(0xab), false);
    expect(store.pendingUploadTickets).toBe(1);

    // Advance past TTL: periodic sweep evicts aborted upload buffer automatically.
    clock += 1_500;
    await Bun.sleep(100);
    expect(store.pendingUploadTickets).toBe(0);

    // On-access sweep also evicts expired upload and read tickets immediately.
    const id2 = blobId();
    const res2 = store.reserve(id2, 16);
    if (res2.exists) throw new Error("expected new reservation");
    store.putCiphertext(id2, res2.ticket, new Uint8Array(16).fill(0xcd));
    const read = store.issueReadTicket(id2);
    expect(read).not.toBeNull();
    expect(store.pendingReadTickets).toBe(1);

    const id3 = blobId();
    const res3 = store.reserve(id3, 64);
    if (res3.exists) throw new Error("expected new reservation");
    store.putChunk(id3, res3.ticket, 0, new Uint8Array(32), false);
    expect(store.pendingUploadTickets).toBe(1);

    clock += 1_500;
    expect(() => store.putChunk(id3, res3.ticket, 32, new Uint8Array(32), true)).toThrow();
    expect(store.pendingUploadTickets).toBe(0);
    expect(store.pendingReadTickets).toBe(0);
  } finally {
    store.close();
  }
});

test("LocalEncryptedBlobStore.getChunk reads offset slices without calling full-file getCiphertext", () => {
  const home = tempDir("bosun-blob-slice-");
  const store = new LocalEncryptedBlobStore(home, Date.now, { sweepIntervalMs: 0 });
  try {
    const id = blobId();
    const payload = new Uint8Array(1_500_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    const res = store.reserve(id, payload.byteLength);
    if (res.exists) throw new Error("expected new reservation");
    store.putCiphertext(id, res.ticket, payload);

    // Guard: getChunk must NOT call full-file getCiphertext.
    store.getCiphertext = () => { throw new Error("getChunk must use offset slice reads"); };

    const ticket = store.issueReadTicket(id)!;
    const assembled: Uint8Array[] = [];
    let offset = 0;
    const chunkLimit = 512 * 1024;
    for (;;) {
      const page = store.getChunk(id, ticket.ticket, offset, chunkLimit);
      expect(page.totalBytes).toBe(payload.byteLength);
      assembled.push(page.chunk);
      offset += page.chunk.byteLength;
      if (page.done) break;
    }
    expect(Buffer.concat(assembled)).toEqual(Buffer.from(payload));
    expect(store.pendingReadTickets).toBe(0);

    // Out-of-range offset throws invalid; missing blob throws not_found.
    const ticket2 = store.issueReadTicket(id)!;
    expect(() => store.getChunk(id, ticket2.ticket, payload.byteLength + 1, 64)).toThrow();
    store.delete(id);
    expect(() => store.getChunk(id, ticket2.ticket, 0, 64)).toThrow();
    expect(store.pendingReadTickets).toBe(0);
  } finally {
    store.close();
  }
});

test("createLocalPeerVerifier caches macOS codesign by (pid, startedAt, exe) with TTL and bounded size", async () => {
  expect(PEER_CODESIGN_CACHE_TTL_MS).toBe(60_000);
  expect(PEER_CODESIGN_CACHE_MAX).toBe(128);
  const dir = tempDir("bosun-peer-cache-");
  const binA = join(dir, "client-a");
  const binB = join(dir, "client-b");
  writeFileSync(binA, "a", { mode: 0o755 });
  writeFileSync(binB, "b", { mode: 0o755 });
  let clock = 1_700_000_000_000;
  let verifyCalls = 0;
  let displayCalls = 0;

  const verifier = createLocalPeerVerifier({
    channel: "production",
    platform: "darwin",
    ownUid: 501,
    expectedTeamId: "TEAM123456",
    cacheTtlMs: 60_000,
    cacheMaxEntries: 2,
    now: () => clock,
    run: async (argv) => {
      const target = argv.at(-1)!;
      if (argv.includes("--verify")) {
        verifyCalls++;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      displayCalls++;
      const id = target === binA ? "dev.bosun.client" : "dev.bosun.untrusted";
      return { exitCode: 0, stdout: "", stderr: `Identifier=${id}\nTeamIdentifier=TEAM123456\n`, timedOut: false };
    },
  });

  // First check executes codesign once (verify + display).
  expect(await verifier({ uid: 501, pid: 42, identity: { exe: binA, startedAt: "t1" } })).toBe(true);
  expect(verifyCalls).toBe(1);
  expect(displayCalls).toBe(1);

  // Repeated check with identical (pid, startedAt, exe) hits cache: zero extra codesign forks.
  expect(await verifier({ uid: 501, pid: 42, identity: { exe: binA, startedAt: "t1" } })).toBe(true);
  expect(verifyCalls).toBe(1);
  expect(displayCalls).toBe(1);

  // PID reuse (same pid, DIFFERENT startedAt) MUST miss cache and re-verify.
  expect(await verifier({ uid: 501, pid: 42, identity: { exe: binB, startedAt: "t2" } })).toBe(false);
  expect(verifyCalls).toBe(2);
  expect(displayCalls).toBe(2);

  // Same pid and startedAt with DIFFERENT exe MUST miss cache and re-verify (also evicting oldest entry at max=2).
  expect(await verifier({ uid: 501, pid: 43, identity: { exe: binA, startedAt: "t3" } })).toBe(true);
  expect(verifyCalls).toBe(3);

  // Because maxEntries=2, (42, t1, binA) was evicted when (43, t3, binA) was inserted.
  expect(await verifier({ uid: 501, pid: 42, identity: { exe: binA, startedAt: "t1" } })).toBe(true);
  expect(verifyCalls).toBe(4);

  // Advancing past 60s TTL expires the cached entry.
  clock += 60_001;
  expect(await verifier({ uid: 501, pid: 42, identity: { exe: binA, startedAt: "t1" } })).toBe(true);
  expect(verifyCalls).toBe(5);
});

test("LocalRelayBroker configures SQLite memory PRAGMAs and checkpoints cleanly on stop", async () => {
  const home = tempDir("bosun-relay-pragma-");
  const daemon = createDevice("machine");
  const broker = new LocalRelayBroker({ home, daemon });
  try {
    const db = (broker as unknown as { db: import("bun:sqlite").Database }).db;
    expect(db.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-8000);
    expect(db.query<{ journal_size_limit: number }, []>("PRAGMA journal_size_limit").get()?.journal_size_limit).toBe(33554432);
    expect(db.query<{ temp_store: number }, []>("PRAGMA temp_store").get()?.temp_store).toBe(2);
  } finally {
    await broker.stop();
  }
});

test("LocalRelayBroker local_status reports verified paired account/relay and still blocks local_bootstrap when paired", async () => {
  const home = tempDir("bosun-relay-paired-status-");
  const daemon = createDevice("machine");
  const pairedAcc = "acc_12345678901234567890123456";
  const pairedUrl = "wss://beta.example.test/ws";
  const broker = new LocalRelayBroker({
    home,
    daemon,
    isPaired: () => true,
    pairedInfo: () => ({ account: pairedAcc, relay: pairedUrl }),
  });
  try {
    const ws = broker.openInProcessWebSocket("ws://127.0.0.1/ws");
    if (ws.readyState !== 1) {
      await new Promise<void>((resolve) => {
        ws.onopen = () => resolve();
      });
    }
    const inbox: Record<string, unknown>[] = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    ws.onmessage = (ev) => {
      const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(parsed);
      else inbox.push(parsed);
    };
    const nextMsg = () =>
      inbox.length
        ? Promise.resolve(inbox.shift()!)
        : new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));

    ws.send(JSON.stringify({ v: 0, t: "local_status", account: pairedAcc }));
    const status = await nextMsg();
    expect(status.t).toBe("local_status_result");
    expect(status.device).toBe(daemon.device);
    expect(status.paired).toBe(true);
    expect(status.account).toBe(pairedAcc);
    expect(status.pairedAccount).toBe(pairedAcc);
    expect(status.pairedRelay).toBe(pairedUrl);
    expect(status.localMode).toBe(false);
    expect(status.joinRequest).toBeUndefined();

    // local_bootstrap MUST stay strictly rejected when cloud-paired.
    ws.send(JSON.stringify({ v: 0, t: "local_bootstrap", account: pairedAcc, entries: [], grants: [] }));
    const boot = await nextMsg();
    expect(boot.t).toBe("error");
    expect(boot.code).toBe("already_paired");
    ws.close();
  } finally {
    await broker.stop();
  }
});
