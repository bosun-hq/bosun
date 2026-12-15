import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { canonicalBytes, openBlob, sealBlob } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { accountKey, addEntry, buildDiscovery, buildGrant, buildThreadMeta, commitThreadKey, committedAccountKey, createDevice, cutoffFor, deviceSigner, DirectQueueBudget, joinRequest, keyActiveEntry, Keyring, newKey, newThread as newThreadDescriptor, openCommand, openDiscovery, openGrant, revokeEntry, threadIdOf, type DiscoveryEnvelope, type GrantEnvelope, type Inventory } from "@bosun/identity";
import { b64u, fromB64u, buildMeta, buildRecord, EMPTY_META_CURSOR, extendMetaCursor, META_FUTURE_MS, META_PAGE_ROWS, metaEnvelopeDigest, openMetaCheckpointPart, resultCommandId, sealMetaCheckpointPart, signMetaCheckpoint, type MetaCheckpoint, type MetaStreamCursor, type MetaUpdate } from "@bosun/protocol";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { mkdir, utimes } from "node:fs/promises";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter";
import { fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query";
import { openCodexAdapter } from "../../apps/bosund/src/adapters/codex/index";
import { Bosund } from "../../apps/bosund/src/bosund";
import { SqliteEventLog } from "../../apps/bosund/src/eventlog";
import { ScratchWorkspace } from "../../apps/bosund/src/scratch/files";
import { DaemonStore } from "../../apps/bosund/src/store";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types";
import { fixture, fixtureStore, relayUrl, TestClient, until } from "../../apps/bosund/src/testing/e2e";
import { MachineIdentity, nextDiscoverySeq } from "../../apps/bosund/src/identity";
import { VERSION } from "../../apps/bosund/src/version";
import { bosunPaths } from "../../apps/bosund/src/config";
import { addProject, FileProjectRegistry, projectsPath, StaticProjectRegistry } from "../../apps/bosund/src/projects/index";
import { InventoryService, inventoryPaths } from "../../apps/bosund/src/inventory";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery";
import type { RateLimitState, RuntimeInventory } from "../../apps/bosund/src/inventory/types";
import type { AdapterFactory } from "../../apps/bosund/src/thread";
import { FirstMessageJournal } from "../../apps/client/src/commands/first-message-journal";
import type { NewThread } from "../../apps/client/src/commands/types";
import { LiveSession } from "../../apps/client/src/data/live-session";
import { createTerminalTabs, type TerminalTabs } from "../../apps/client/src/data/terminal";
import { PrivateDirectRoutes } from "../../apps/client/src/net/private-direct";
import type { ProjectionCursor, ProjectionStore } from "../../apps/client/src/data/record-projection";
import { usageHistory } from "../../apps/client/src/data/usage-history";
import { usageQuota } from "../../apps/client/src/data/usage-quota";
import { detailRows, totals } from "../../apps/client/src/data/usageModel";
import { runtimeDetails, runtimeHealth, runtimePrivacy, runtimeQuota } from "../../apps/client/src/data/runtime-labels";
import { codexChildThread } from "../../apps/client/src/data/threadRelationships";
import { ThreadMetadataSync } from "../../apps/client/src/data/thread-meta-sync";
import type { DataEvent, PendingAttachment, Position } from "../../apps/client/src/data/types";
import { editorTarget, remoteEditorUrl } from "../../apps/client/src/editorTargets";
import { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";
import { openNativeClientStore } from "./native-client-store";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
const useNativeStore = process.env.BOSUN_LIVE_NATIVE_STORE === "1";

class SqliteProjection implements ProjectionStore {
  private readonly db: Database;
  onStagedCursor?: (cursor: NonNullable<Batch["cursors"]>[number]) => void;

  constructor(path = ":memory:") {
    this.db = new Database(path, { strict: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS records (thread TEXT, item TEXT, epoch INTEGER, seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(thread, item));
      CREATE TABLE IF NOT EXISTS cursors (thread TEXT, epoch INTEGER, body TEXT NOT NULL, PRIMARY KEY(thread, epoch));
      CREATE TABLE IF NOT EXISTS meta_envelopes (thread TEXT, signature TEXT, body TEXT NOT NULL, PRIMARY KEY(thread, signature));
      CREATE TABLE IF NOT EXISTS settings (account TEXT, key TEXT, body TEXT NOT NULL, PRIMARY KEY(account, key));
      CREATE TABLE IF NOT EXISTS staged_records (id TEXT, item TEXT, epoch INTEGER, seq INTEGER, body TEXT, PRIMARY KEY(id,item));
      CREATE TABLE IF NOT EXISTS staged_cursors (id TEXT, epoch INTEGER, body TEXT, PRIMARY KEY(id,epoch));
      CREATE TABLE IF NOT EXISTS staged_proofs (id TEXT, signature TEXT, body TEXT, PRIMARY KEY(id,signature));
      CREATE TABLE IF NOT EXISTS meta_read_admissions (account TEXT, thread TEXT, signature TEXT, PRIMARY KEY(account, thread, signature));
    `);
  }

  async applyProjection(batch: Batch) {
    let committedCursor: NonNullable<Batch["cursors"]>[number] | undefined;
    this.db.transaction(() => {
      const stage = batch.historyStage;
      if (stage?.operation.kind === "append") {
        for (const row of batch.records ?? []) {
          this.db.run(`INSERT INTO staged_records VALUES (?,?,?,?,?) ON CONFLICT(id,item) DO UPDATE SET
            epoch=excluded.epoch,seq=excluded.seq,body=excluded.body
            WHERE NOT ? AND (excluded.epoch,excluded.seq)>(staged_records.epoch,staged_records.seq)`,
            [stage.id, row.itemId, row.epoch, row.seq, JSON.stringify(row), Number(Boolean(row.seed))]);
        }
        for (const row of batch.cursors ?? []) {
          this.db.run("INSERT OR REPLACE INTO staged_cursors VALUES (?,?,?)", [stage.id, row.epoch, JSON.stringify(row)]);
          committedCursor = row;
        }
        for (const proof of batch.metaEnvelopes ?? []) {
          this.db.run("INSERT OR IGNORE INTO staged_proofs VALUES (?,?,?)", [stage.id, proof.sig, JSON.stringify(proof)]);
        }
        return;
      }
      if (stage) {
        if (stage.operation.kind === "install") {
          const cursor = this.values("SELECT body FROM staged_cursors WHERE id=? ORDER BY epoch DESC LIMIT 1", [stage.id])[0] as NonNullable<Batch["cursors"]>[number] | undefined;
          if (cursor?.epoch !== stage.operation.epoch || cursor.seq !== stage.operation.seq || cursor.headHash !== stage.operation.hash) {
            throw new Error("Staged cutoff mismatch");
          }
          this.db.run("DELETE FROM records WHERE thread=?", [stage.thread]);
          this.db.run("DELETE FROM cursors WHERE thread=?", [stage.thread]);
          this.db.run("INSERT INTO records SELECT ?,item,epoch,seq,body FROM staged_records WHERE id=?", [stage.thread, stage.id]);
          this.db.run("INSERT INTO cursors SELECT ?,epoch,body FROM staged_cursors WHERE id=?", [stage.thread, stage.id]);
          this.db.run("INSERT OR IGNORE INTO meta_envelopes SELECT ?,signature,body FROM staged_proofs WHERE id=?", [stage.thread, stage.id]);
        }
        for (const table of ["staged_records", "staged_cursors", "staged_proofs"]) this.db.run(`DELETE FROM ${table} WHERE id=?`, [stage.id]);
      }
      for (const row of batch.threads ?? []) {
        this.db.run("INSERT OR REPLACE INTO threads VALUES (?, ?)", [row.id, JSON.stringify(row)]);
      }
      for (const row of batch.records ?? []) {
        this.db.run("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?, ?)",
          [row.threadId, row.itemId, row.epoch, row.seq, JSON.stringify(row)]);
      }
      for (const { thread, replaceProofs } of batch.metaSync ?? []) {
        if (replaceProofs) this.db.run("DELETE FROM meta_envelopes WHERE thread=?", [thread]);
      }
      for (const envelope of batch.metaEnvelopes ?? []) {
        this.db.run("INSERT OR IGNORE INTO meta_envelopes VALUES (?, ?, ?)",
          [envelope.thread, envelope.sig, JSON.stringify(envelope)]);
      }
      for (const { account, thread, revision, value } of batch.metaSync ?? []) {
        const key = `meta.resume.v0:${thread}`;
        const current = this.db.query<{ revision: number }, [string, string]>(
          "SELECT json_extract(body, '$.revision') AS revision FROM settings WHERE account = ? AND key = ?").get(account, key);
        if ((current?.revision ?? 0) !== revision) throw new Error("metadata DB revision changed");
        this.db.run("INSERT OR REPLACE INTO settings VALUES (?, ?, ?)", [account, key, JSON.stringify(value)]);
      }
      for (const { account, thread, signatures } of batch.metaReadAdmissions ?? []) {
        for (const signature of signatures) this.db.run("INSERT OR IGNORE INTO meta_read_admissions VALUES (?, ?, ?)", [account, thread, signature]);
      }
      for (const row of batch.cursors ?? []) {
        this.db.run("INSERT OR REPLACE INTO cursors VALUES (?, ?, ?)", [row.threadId, row.epoch, JSON.stringify(row)]);
      }
    })();
    if (committedCursor) this.onStagedCursor?.(committedCursor);
  }

  private values(sql: string, params: (string | number)[] = []): unknown[] {
    return this.db.query<{ body: string }, (string | number)[]>(sql).all(...params).map(row => JSON.parse(row.body));
  }

  async listThreads() { return this.values("SELECT body FROM threads"); }
  async threadState(id: string, includeMetaProofs = false, account?: string) {
    return { cursors: this.values("SELECT body FROM cursors WHERE thread=?", [id]),
      ...(includeMetaProofs ? { metaEnvelopes: this.values("SELECT body FROM meta_envelopes WHERE thread=?", [id]) } : {}),
      ...(includeMetaProofs && account ? { admittedReadProofs: this.db.query<{ signature: string }, [string, string]>(
        "SELECT signature FROM meta_read_admissions WHERE thread=? AND account=?").all(id, account).map(row => row.signature) } : {}) };
  }
  async timeline(id: string, before: Position | null, limit: number) {
    return before
      ? this.values("SELECT body FROM records WHERE thread=? AND (epoch,seq,item)<(?,?,?) ORDER BY epoch DESC,seq DESC,item DESC LIMIT ?",
        [id, before.epoch, before.seq, before.itemId ?? "", limit])
      : this.values("SELECT body FROM records WHERE thread=? ORDER BY epoch DESC,seq DESC,item DESC LIMIT ?", [id, limit]);
  }

  async getSetting(account: string | null, key: string) {
    return this.values("SELECT body FROM settings WHERE account=? AND key=?", [account ?? "", key])[0] ?? null;
  }
  async setSetting(account: string | null, key: string, value: unknown) {
    this.db.run("INSERT OR REPLACE INTO settings VALUES (?, ?, ?)", [account ?? "", key, JSON.stringify(value)]);
  }

  async timelineAfter() { return []; }
  async timelineAround() { return null; }
  async search() { return []; }
  async searchThread() { return []; }
  filenames() {
    return this.db.query<{ file: string }, []>("PRAGMA database_list").all().map(row => row.file);
  }

  close() { this.db.close(); }
}

async function signedSendFixture(options: {
  incoming?: (message: Record<string, unknown>) => boolean;
  outgoing?: (message: Record<string, unknown>, socket: WebSocket, deliver: (message: unknown) => void) => boolean;
  activateAccountKey?: boolean;
} = {}) {
  const relay = await fixture({ signedRelay: true, ...(options.activateAccountKey && { activatedAccountKey: true }) });
  const projection = new SqliteProjection();
  const daemon = await relay.bosund();
  let thread: string | undefined;
  const device = relay.client.keys;
  const secrets = new Map([["device-signing-key", b64u(device.sign.seed)], ["device-encryption-key", b64u(device.box.secretKey)]]);
  const acceptFrame = testFrameReplayStore();
  let session: LiveSession | undefined;
  let currentIdentity: ClientIdentity | undefined;
  const socketFactory = (url: string) => {
    const socket = new WebSocket(url);
    let receive: ((event: MessageEvent) => void) | null;
    Object.defineProperty(socket, "onmessage", { set(handler) { receive = handler; } });
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!thread || options.incoming?.(message) !== false) receive?.(event);
    });
    const send = socket.send.bind(socket);
    socket.send = data => {
      if (thread && typeof data === "string" && options.outgoing?.(JSON.parse(data), socket, message =>
        queueMicrotask(() => receive?.(new MessageEvent("message", { data: JSON.stringify(message) })))) === false) return;
      send(data);
    };
    return socket;
  };
  async function close() {
    session?.stop();
    projection.close();
    await relay.cleanup();
  }
  async function connect() {
    session?.stop();
    const identity = currentIdentity = await ClientIdentity.load({
      devJoin: { enabled: true, account: relay.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        getSetting: projection.getSetting.bind(projection), setSetting: projection.setSetting.bind(projection),
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    session = new LiveSession({ identity, store: projection, url: relayUrl(relay.relay.port!),
      allowInsecureLoopback: true, openSocket: socketFactory, minRetryMs: 20 });
    session.start();
    const source = session.source;
    await until(() => source.connection() === "connected", 3000, "client connection");
    thread ??= await source.createThread({ machineId: relay.machine.device, projectId: relay.project.id, runtime: "fake" });
    await waitFor(async () => (await source.thread(thread!)).summary.location.machineId === relay.machine.device
      ? true : undefined, "verified thread writer");
    return source;
  }
  relay.client.disconnect();
  return { relay, daemon, projection, get thread() { return thread!; }, get identity() { return currentIdentity!; }, connect, close };
}

test("an ended steer in a stale client projection starts a normal turn after signed refusal", async () => {
  let missTerminal = false;
  const f = await signedSendFixture({ incoming: message => !missTerminal || message.t !== "rec" });
  try {
    const source = await f.connect();
    await source.sendMessage(f.thread, "hold fixture");
    const run = await waitFor(async () => (await source.thread(f.thread)).run ?? undefined, "active run");
    missTerminal = true;
    expect(await f.relay.adapters[0]!.interrupt({ run, force: false })).toMatchObject({ ok: true });
    await until(() => f.daemon.store.item(f.thread, run)?.status === "interrupted", 3000, "writer ended run");
    expect((await source.thread(f.thread)).run).toBe(run);
    const delivery: string[] = [];
    await source.steer(f.thread, "Follow-up fixture", [], run, undefined, (_item, command) => {
      delivery.push(command!.id);
    });
    expect(new Set(delivery).size).toBe(2);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(2);
    expect(f.daemon.store.items(f.thread, "run")).toHaveLength(2);
    const followUp = f.daemon.store.items(f.thread, "user_message").find(row => row.data.text === "Follow-up fixture");
    expect(followUp?.run).toBeTruthy();
    expect(followUp?.run).not.toBe(run);
  } finally { await f.close(); }
});

test.each(["queue", "steer"] as const)("replacement turn respects the composer’s %s preference after signed stale refusal", async duringRun => {
  const envelopes: Record<string, unknown>[] = [];
  const f = await signedSendFixture({ outgoing(message) {
    if (message.t === "cmd") envelopes.push(message);
    return true;
  } });
  try {
    const source = await f.connect();
    await source.sendMessage(f.thread, "hold first fixture");
    const first = await waitFor(async () => (await source.thread(f.thread)).run ?? undefined, "first run");
    await f.relay.adapters[0]!.interrupt({ run: first, force: false });
    await until(() => f.daemon.store.item(f.thread, first)?.status === "interrupted", 3000, "first run ended");
    await source.sendMessage(f.thread, "hold replacement fixture");
    const replacement = await waitFor(async () => {
      const run = (await source.thread(f.thread)).run;
      return run && run !== first ? run : undefined;
    }, "replacement run");
    const draft = source.composerDraftStorage!;
    const input = "Replacement fixture";
    const refs = [{ ref: "ref_fixture", label: "fixture reference" }];
    let previousReceipt: string | undefined;
    await source.steer(f.thread, input, [], first, refs, async (_item, command) => {
      await draft.stage!(f.thread, input, command!, "editable", previousReceipt);
      previousReceipt = resultCommandId(command!);
    }, duringRun);
    const [steer, followUp] = envelopes.slice(-2).map(envelope =>
      openCommand(envelope, { list: f.daemon.identity.list, me: f.relay.machine }).body);
    expect(steer).toMatchObject({ delivery: "steer", expectedRun: first, text: input, refs: [{ ref: "ref_fixture" }] });
    expect(followUp).toMatchObject({ delivery: duringRun, text: input, refs: [{ ref: "ref_fixture" }] });
    if (duringRun === "steer") expect(followUp!.expectedRun).toBe(replacement);
    const messages = f.daemon.store.items(f.thread, "user_message").filter(row => row.data.text === input);
    expect(messages).toHaveLength(1);
    if (duringRun === "queue") expect(messages[0]!.status).toBe("pending");
    else expect(messages[0]!.run).toBe(replacement);
    expect(await draft.recoveryCopies!(f.thread)).toEqual([]);
  } finally { await f.close(); }
});

test("replaying an unconfirmed steer converts only after its original signed refusal", async () => {
  const sent: Record<string, unknown>[] = [];
  let interruptPublish = false;
  const f = await signedSendFixture({ outgoing(message, _socket, deliver) {
    if (message.t !== "cmd" || !interruptPublish) return true;
    sent.push(message);
    if (sent.length !== 1) return true;
    deliver({ v: 0, t: "expired", id: message.id, to: message.to });
    return false;
  } });
  try {
    const source = await f.connect();
    await source.sendMessage(f.thread, "hold retry fixture");
    const run = await waitFor(async () => (await source.thread(f.thread)).run ?? undefined, "run before retry");
    const draft = source.composerDraftStorage!;
    const input = "Retried steer fixture";
    const refs = [{ ref: "ref_fixture", label: "fixture ref" }];
    interruptPublish = true;
    await expect(source.steer(f.thread, input, [], run, refs, (_item, command) =>
      draft.stage!(f.thread, input, command!, "editable"))).rejects.toMatchObject({ code: "expired" });
    const [copy] = await draft.recoveryCopies!(f.thread);
    await f.relay.adapters[0]!.interrupt({ run, force: false });
    await until(() => f.daemon.store.item(f.thread, run)?.status === "interrupted", 3000, "run ended before retry");
    const reopened = await f.connect();
    await reopened.retryComposerSend(f.thread, copy!.receipt);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]!.id).not.toBe(sent[0]!.id);
    expect(openCommand(sent[2], { list: f.daemon.identity.list, me: f.relay.machine }).body)
      .toMatchObject({ text: input, delivery: "new", refs: [{ ref: "ref_fixture" }] });
    expect(f.daemon.store.items(f.thread, "user_message").filter(row => row.data.text === input)).toHaveLength(1);
    expect(await reopened.composerDraftStorage!.recoveryCopies!(f.thread)).toEqual([]);
  } finally { await f.close(); }
});

test("losing relay custody and writer receipts resends the exact envelope without starting another turn", async () => {
  const sent: Record<string, unknown>[] = [];
  const f = await signedSendFixture({
    outgoing(message, socket) {
      if (message.t !== "cmd") return true;
      sent.push(message);
      if (sent.length !== 2) return true;
      // Lose the connection before receiving the second publish acknowledgement.
      socket.close(4000);
      return false;
    },
    incoming: message => sent.length > 1 || (message.t !== "queued" && message.t !== "cmd"),
  });
  try {
    await (await f.connect()).sendMessage(f.thread, "Lost receipts fixture");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(1);
    expect(f.daemon.store.items(f.thread, "run")).toHaveLength(1);
  } finally { await f.close(); }
}, 10_000);

test("a socket closed between checkpoint and publish leaves a definitely unsent draft", async () => {
  let connectedSocket: WebSocket | undefined;
  let writes = 0;
  const f = await signedSendFixture({ outgoing(message, socket) {
    connectedSocket = socket;
    if (message.t === "cmd") writes += 1;
    return true;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "Unsent fixture";
    await draft.write(f.thread, input);
    await expect(source.sendMessage(f.thread, input, [], undefined, async (_item, command) => {
      await draft.stage!(f.thread, input, command!, "editable");
      connectedSocket!.close(4000);
    })).rejects.toMatchObject({ name: "ProtocolError", code: "not_sent" });
    expect(await draft.read(f.thread)).toBe(input);
    expect(writes).toBe(0);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(0);
  } finally { await f.close(); }
});

test.each(["too_large", "rate_limited"] as const)("a relay %s refusal keeps the original command identity", async code => {
  const sent: Record<string, unknown>[] = [];
  const f = await signedSendFixture({ outgoing(message, _socket, deliver) {
    if (message.t !== "cmd") return true;
    sent.push(message);
    if (sent.length !== 1) return true;
    deliver({ v: 0, t: "error", id: message.id, code, ...(code === "rate_limited" && { to: message.to }) });
    return false;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "Relay refusal fixture";
    const send = source.sendMessage(f.thread, input, [], undefined,
      (_item, command) => draft.stage!(f.thread, input, command!, "editable"));
    if (code === "too_large") {
      await expect(send).rejects.toMatchObject({ code });
      const [copy] = await draft.recoveryCopies!(f.thread);
      expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(0);
      await (await f.connect()).retryComposerSend(f.thread, copy!.receipt);
    } else await send;
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(1);
  } finally { await f.close(); }
}, 10_000);

test("unsigned relay revoked_device notice preserves unknown state and allows exact-envelope retry", async () => {
  const sent: Record<string, unknown>[] = [];
  const f = await signedSendFixture({ outgoing(message, _socket, deliver) {
    if (message.t !== "cmd") return true;
    sent.push(message);
    if (sent.length !== 1) return true;
    deliver({ v: 0, t: "error", id: message.id, to: message.to, code: "revoked_device" });
    return false;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "Unsigned relay revocation fixture";
    await expect(source.sendMessage(f.thread, input, [], undefined,
      (_item, command) => draft.stage!(f.thread, input, command!, "editable")))
      .rejects.toMatchObject({ code: "revoked" });
    expect(await draft.read(f.thread)).toBe("");
    const [copy] = await draft.recoveryCopies!(f.thread);
    expect(copy).toMatchObject({ text: input });
    expect(copy?.refusal).toBeUndefined();
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(0);
    await (await f.connect()).retryComposerSend(f.thread, copy!.receipt);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(1);
    expect(await draft.recoveryCopies!(f.thread)).toEqual([]);
  } finally { await f.close(); }
}, 10_000);

test("verified revoked recipient and retired sending device produce distinct send errors and preserve unknown retry state", async () => {
  let dropSend = false;
  const f = await signedSendFixture({ outgoing(message, _socket, deliver) {
    if (message.t !== "cmd" || !dropSend) return true;
    deliver({ v: 0, t: "expired", id: message.id, to: message.to });
    return false;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "Verified revocation fixture";
    dropSend = true;
    await expect(source.sendMessage(f.thread, input, [], undefined,
      (_item, command) => draft.stage!(f.thread, input, command!, "editable")))
      .rejects.toMatchObject({ code: "expired" });
    const [copy] = await draft.recoveryCopies!(f.thread);
    expect(copy?.text).toBe(input);

    // 1. Verified recipient revocation via signed device list.
    const client = f.relay.client;
    await client.connect();
    const revokeMachine = revokeEntry(client.list, deviceSigner(client.keys), f.relay.machine.device, Date.now());
    client.list.append(revokeMachine);
    await client.publish(revokeMachine);
    await until(() => f.identity.checkpoint()?.seq === revokeMachine.seq, 3000, "client verified recipient revocation");

    await expect(source.sendMessage(f.thread, "unsent after recipient revoke")).rejects.toMatchObject({ code: "recipient_revoked" });
    await expect(source.retryComposerSend(f.thread, copy!.receipt)).rejects.toMatchObject({ code: "recipient_revoked" });
    expect((await draft.recoveryCopies!(f.thread)).map(entry => ({ receipt: entry.receipt, text: entry.text })))
      .toEqual([{ receipt: copy!.receipt, text: input }]);

    // 2. Retired sending device takes precedence and reports sender_revoked without losing unknown recovery state.
    await f.identity.retire();
    await expect(source.retryComposerSend(f.thread, copy!.receipt)).rejects.toMatchObject({ code: "sender_revoked" });
    expect((await draft.recoveryCopies!(f.thread)).map(entry => ({ receipt: entry.receipt, text: entry.text })))
      .toEqual([{ receipt: copy!.receipt, text: input }]);
  } finally { await f.close(); }
}, 10_000);

test("rotating the account key after the send checkpoint preserves the device-sealed command", async () => {
  const sent: Record<string, unknown>[] = [];
  const f = await signedSendFixture({ activateAccountKey: true, outgoing(message) {
    if (message.t === "cmd") sent.push(message);
    return true;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "Key rotation fixture";
    const client = f.relay.client;
    await client.connect();
    await source.sendMessage(f.thread, input, [], undefined, async (_item, command) => {
      await draft.stage!(f.thread, input, command!, "editable");
      const at = Date.now();
      const rotated = accountKey({ list: client.list, author: client.keys, at });
      client.list.append(rotated.entry);
      await client.publish(rotated.entry);
      for (const grant of rotated.grants) {
        client.ws!.send(JSON.stringify(grant));
        await until(() => client.inbox.some(m => m.t === "granted" && m.key === grant.key && m.to === grant.to),
          3000, "rotation grant stored");
      }
      const active = keyActiveEntry(client.list, deviceSigner(client.keys), rotated.material.key, at);
      client.list.append(active);
      await client.publish(active);
      await until(() => f.daemon.identity.list.activeAccountKey === rotated.material.key, 3000, "writer activated the new account key");
      expect(sent).toHaveLength(0);
    });
    expect(sent).toHaveLength(1);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(1);
  } finally { await f.close(); }
}, 10_000);

test.skipIf(process.env.BOSUN_SEND_WAIT_SMOKE !== "1")("after 60 seconds with no ack a cold client can retry the encrypted checkpoint", async () => {
  const sent: Record<string, unknown>[] = [];
  let drop = true;
  const f = await signedSendFixture({ outgoing(message) {
    if (message.t !== "cmd") return true;
    sent.push(message);
    return !drop;
  } });
  try {
    const source = await f.connect();
    const draft = source.composerDraftStorage!;
    const input = "No receipt fixture";
    const start = performance.now();
    await expect(source.sendMessage(f.thread, input, [], undefined, (_item, command) =>
      draft.stage!(f.thread, input, command!, "editable"))).rejects.toMatchObject({ code: "relay_unconfirmed" });
    expect(performance.now() - start).toBeGreaterThanOrEqual(59_900);
    const [copy] = await draft.recoveryCopies!(f.thread);
    expect(await draft.read(f.thread)).toBe("");
    expect(copy?.text).toBe(input);
    expect(sent.length).toBeGreaterThan(1);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(0);
    drop = false;
    const reopened = await f.connect();
    await reopened.retryComposerSend(f.thread, copy!.receipt);
    expect(sent.every(message => JSON.stringify(message) === JSON.stringify(sent[0]))).toBe(true);
    expect(f.daemon.store.items(f.thread, "user_message")).toHaveLength(1);
    expect(await reopened.composerDraftStorage!.recoveryCopies!(f.thread)).toEqual([]);
  } finally { await f.close(); }
}, 75_000);

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, description: string, timeout = 3_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for " + description);
}

test("the live client continues a native import after signed registration of its discovered project", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const store = new SqliteProjection();
  let live: LiveSession | undefined;
  try {
    const home = join(f.dir, "native-home");
    const checkout = join(f.dir, "continuation-project");
    const transcripts = join(home, ".claude", "projects", "fixture");
    await mkdir(checkout);
    await mkdir(transcripts, { recursive: true });
    expect(Bun.spawnSync(["git", "-C", checkout, "init", "-q"]).exitCode).toBe(0);
    const transcript = join(transcripts, "fixture.jsonl");
    const at = Date.now() - 15 * 60_000;
    const sessionId = "fixture-native-session";
    const history = "Fixture history belongs to the original native import";
    await Bun.write(transcript, JSON.stringify({
      type: "user", sessionId, cwd: checkout, timestamp: new Date(at).toISOString(),
      message: { role: "user", content: history },
    }) + "\n");
    await utimes(transcript, at / 1_000, at / 1_000);

    const paths = bosunPaths(join(f.dir, "native-writer-state"));
    const env = { HOME: home, BOSUN_HOME: paths.home, PATH: process.env.PATH };
    const registry = new FileProjectRegistry(projectsPath(paths), { env });
    const suggestions = registry.suggestions.bind(registry);
    // Keep real Git and transcript discovery while allowing this fixture's temporary root.
    registry.suggestions = options => suggestions({ ...options, ignoreRoots: [] });
    const runtime: RuntimeInventory = {
      id: "claude", name: "Claude Code", installed: true, version: "fixture", path: null,
      login: "logged_in", accounts: [], health: { ok: true, checkedAt: at, failure: null },
    };
    const inventory: DiscoveryInventory = {
      refreshRuntimes: async () => [runtime], inventory: () => [runtime], rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "continuation-fixture",
    };
    const daemon = await f.bosund({
      projects: registry, nativeHistoryEnv: env, discovery: { name: "Continuation fixture", inventory },
    });
    const reader = f.client.keys;
    const secrets = new Map([
      ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
    ]);
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        getSetting: store.getSetting.bind(store),
        setSetting: store.setSetting.bind(store),
        async acceptFrame(thread, author, boot, n, at, now) {
          return acceptFrame({ thread, author, boot, n, at, now });
        },
      },
      secureStore: {
        async get(key) { return secrets.get(key) ?? null; },
        async set(key, value) { secrets.set(key, value); },
      },
    });
    f.client.disconnect();
    const outgoing: string[] = [];
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = data => {
          if (typeof data === "string" && JSON.parse(data).t === "cmd") outgoing.push(data);
          return send(data);
        };
        return socket;
      },
    });
    live.start();
    const { source } = live;
    const imported = await waitFor(async () => (await source.threads()).find(row =>
      row.imported?.data.importedFrom.source === "claude"), "verified native import");
    expect(imported.imported?.data).toMatchObject({ project: null, group: { kind: "candidate" } });
    expect(imported.location.projectId).toBeUndefined();
    const projectSource = source.projectSource;
    if (!projectSource?.discovered || !projectSource.addDiscovered) throw new Error("Live project discovery is missing");
    const candidate = await waitFor(async () => {
      const writer = (await source.machines()).find(row => row.id === f.machine.device);
      if (writer?.online) return (await projectSource.discovered!()).find(row => row.machineId === writer.id && row.path === checkout);
    }, "verified discovery candidate");
    const added = await projectSource.addDiscovered(candidate.machineId, candidate.path);
    if (!added.ok) throw new Error(`Signed candidate registration failed: ${added.reason}`);
    const project = added.project.id;
    await waitFor(async () => (await projectSource.projects()).find(row =>
      row.machineId === f.machine.device && row.id === project), "signed project inventory");
    const regrouped = await waitFor(async () => {
      const { summary } = await source.thread(imported.id);
      if (summary.location.projectId === project && live?.["relay"].threadLive(imported.id)) return summary;
    }, "signed import project reassociation");
    expect(regrouped.imported?.data.project).toBeNull();
    expect(source.canContinueImportedThread?.(regrouped)).toBe(true);
    const before = f.relay.store.head(imported.id, f.account)!;
    await until(() => daemon.store.uplink(imported.id).seq === before.seq);
    const writer = daemon.bosund["writer"](imported.id);
    const now = Date.now();
    const snapshot = buildRecord({
      thread: imported.id, epoch: before.epoch + 1, seq: 1, prev: before.hash,
      threadKey: daemon.identity.threadKey(imported.id),
      writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed },
      body: { item: "itm_continuation_snapshot", kind: "snapshot", status: "completed", ts: now,
        data: { fromEpoch: before.epoch, upToSeq: before.seq, headHash: b64u(before.hash),
          items: 0, state: { carry: true }, meta: { inline: [] } } },
    });
    expect(writer.appendScheduledSnapshot(snapshot, now)).toBe(true);
    await waitFor(async () => {
      const cursor = await live!["projection"].cursor(imported.id);
      if (cursor.epoch === snapshot.envelope.epoch && live!["relay"].threadLive(imported.id)) return cursor;
    }, "same-key snapshot committed");
    const originalHead = f.relay.store.head(imported.id, f.account);
    expect(originalHead).toMatchObject({ epoch: snapshot.envelope.epoch, seq: 1 });

    if (!source.continueImportedThread) throw new Error("Live import continuation is missing");
    const result = await source.continueImportedThread(imported.id, "context");
    if (!result.ok) throw new Error(`Signed continuation failed: ${result.reason}`);
    const operations = outgoing.map(text => JSON.parse(text)).filter(command => command.to === f.machine.device).map(command =>
      openCommand(command, { list: f.client.list, me: f.machine }).body);
    const continuation = operations.find(operation => operation.op === "thread_continue_import");
    expect(operations.map(operation => operation.op)).toEqual(["project_add", "thread_continue_import"]);
    if (!continuation) throw new Error("The live client did not send a continuation command");
    expect(continuation).toEqual({
      op: "thread_continue_import", sourceThread: imported.id, project, method: "context", thread: result.threadId,
      nonce: expect.any(String), ckpt: f.client.list.checkpoint(),
    });
    expect(result.threadId).toBe(threadIdOf({
      account: f.account, writer: f.machine.device, nonce: continuation.nonce as string,
    }));
    for (const value of [checkout, sessionId, history]) {
      expect(outgoing.every(envelope => !envelope.includes(value))).toBe(true);
    }

    const destination = await waitFor(async () => (await source.threads()).find(row =>
      row.id === result.threadId && row.continuedFrom?.threadId === imported.id), "continued thread projection");
    expect(destination.continuedFrom).toEqual({ threadId: imported.id, method: "context" });
    expect(destination.location).toMatchObject({ machineId: f.machine.device, projectId: project, runtime: "Claude Code" });
    expect((await source.thread(result.threadId)).summary.continuedFrom).toEqual(destination.continuedFrom);
    expect(source.canContinueImportedThread?.(destination)).toBe(false);
    expect(daemon.store.threads().map(thread => thread.thread).sort()).toEqual([imported.id, result.threadId].sort());
    expect(f.relay.store.head(imported.id, f.account)).toEqual(originalHead);
    expect(f.adapters).toHaveLength(0);
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test("the terminal panel preserves input through an idle probe and opens the first new PTY after a daemon restart", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const store = new SqliteProjection();
  let live: LiveSession | undefined;
  let tabs: TerminalTabs | undefined;
  let tabId: string | undefined;
  const warn = spyOn(console, "warn");
  try {
    const reader = f.client.keys;
    const inventory: DiscoveryInventory = {
      async refreshRuntimes() { return []; },
      inventory: () => [], rateLimits: () => [], quotaSink: () => () => {},
      accountFor: () => "terminal-fixture",
    };
    const paths = bosunPaths(join(f.dir, "terminal-project-registry"));
    const project = await addProject(paths, f.project.path, f.project.id);
    const appServer = join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts");
    const writer = {
      openAdapter: async (_info: unknown, config: AdapterConfig) => openCodexAdapter({ ...config,
        argv: [process.execPath, appServer, config.resume ? "resume" : "live-stream", join(f.dir, "codex-started")],
      }),
      projects: new FileProjectRegistry(projectsPath(paths)),
      discovery: { name: "Terminal fixture", inventory },
      terminalAccess: () => ({
        localOverride: null, machineFence: 0, vetoes: new Map(), vetoFences: new Map(),
      }),
    };
    const firstDaemon = await f.bosund(writer);
    const threadId = await f.createThread("codex");
    expect(await f.client.call({ op: "send", thread: threadId, text: "Open the fixture Codex session", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => firstDaemon.store.items(threadId, "run").some(run => run.status === "completed"), 3000, "native Codex turn saved for resume");
    f.client.disconnect();

    const secrets = new Map([
      ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
    ]);
    const acceptFrame = testFrameReplayStore();
    const settingsSaved = Promise.withResolvers<void>();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        async getSetting(account, key) {
          if (key.endsWith("/settings.chat.usageLimit.onLimit")) await settingsSaved.promise;
          return store.getSetting(account, key);
        },
        setSetting: store.setSetting.bind(store),
        async acceptFrame(thread, author, boot, n, at, now) {
          return acceptFrame({ thread, author, boot, n, at, now });
        },
      },
      secureStore: {
        async get(key) { return secrets.get(key) ?? null; },
        async set(key, value) { secrets.set(key, value); },
      },
    });

    let pendingSetting: Promise<unknown> | undefined;
    const openTerminal = identity.openTerminal.bind(identity);
    identity.openTerminal = async raw => {
      const opened = await openTerminal(raw);
      if (!pendingSetting && opened.body.op === "terminal_output" && "data" in opened.body &&
          new TextDecoder().decode(fromB64u(opened.body.data)).includes("MIDDLE-FIXTURE")) {
        pendingSetting = identity.stageUsageLimitSetting("settings.chat.usageLimit.onLimit", {
          value: "ask", hlc: { wall: Date.now(), n: 0, dev: identity.deviceId },
        });
        void pendingSetting.catch(() => {});
      }
      return opened;
    };

    const directWire: string[] = [];
    let directSent = 0;
    const delayedDiscovery: MessageEvent[] = [];
    let withholdInventory = false;
    let accountSocket: WebSocket | undefined;
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = accountSocket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = data => {
          if (typeof data === "string" && JSON.parse(data).t === "device_direct") directSent++;
          send(data);
        };
        socket.addEventListener("message", event => {
          if (typeof event.data !== "string") return;
          const frame = JSON.parse(event.data);
          if (frame.t === "device_direct") directWire.push(event.data);
          if (withholdInventory && frame.t === "disc" && frame.author === f.machine.device) {
            event.stopImmediatePropagation();
            delayedDiscovery.push(event);
          }
        });
        return socket;
      },
    });
    const { source } = live;
    live.start();
    const summary = await waitFor(async () => (await source.threads()).find(row => row.id === threadId), "verified terminal thread");
    expect(summary.location).toMatchObject({ machineId: f.machine.device, projectId: f.project.id });
    let machine = await waitFor(async () => (await source.machines()).find(row =>
      row.id === summary.location.machineId && row.online && row.terminalInstance), "verified terminal discovery");
    // Automatic readiness can be advertised before this reader finishes replaying the thread.
    await waitFor(() => live?.["relay"].threadLive(threadId) || undefined, "terminal thread replay barrier");
    const transport = source.terminalTransport;
    if (!transport) throw new Error("LiveSession did not expose a terminal transport");
    let liveAttachments = 0;
    let openAttempts = 0;
    const terminal = tabs = createTerminalTabs({
      threadId,
      transport: { open(request) {
        openAttempts++;
        const handle = transport.open(request);
        handle.onState(state => { if (state === "live") liveAttachments++; });
        return handle;
      } },
      machine: () => machine,
      connection: () => source.connection(),
    });
    const opened = terminal.add({ cols: 80, rows: 24 });
    if (!opened.ok) throw new Error("The terminal panel model could not open a tab");
    const id = tabId = opened.id;
    const decoder = new TextDecoder();
    let displayed = "";
    const mountSink = (id: string) => terminal.attachSink(id, {
      write(bytes) { displayed += decoder.decode(bytes, { stream: true }); },
      reset() { displayed = ""; },
      gap() { throw new Error("Unexpected replay gap in terminal fixture"); },
    });
    let unmount = mountSink(id);
    const waitForReattach = (id: string, previousAttachments: number) => waitFor(
      () => (liveAttachments > previousAttachments && terminal.getSnapshot().tabs.find(tab => tab.id === id)?.state === "live") || undefined,
      "same shell reattached",
    );
    await waitFor(() => {
      const tab = terminal.getSnapshot().tabs.find(row => row.id === id);
      if (tab?.error) {
        const outcomes = f.logs.filter(line => line.startsWith("terminal open") || line === "direct request failed");
        throw new Error(`Signed terminal failed with ${tab.error}; received ${directWire.length} direct frames; ${outcomes.join(" ")}`);
      }
      return tab?.state === "live" ? tab : undefined;
    }, "signed terminal open");
    // The PTY is open before the login shell has finished setting up its input.
    await waitFor(() => /[#$] $/.test(stripVTControlCharacters(displayed)) || undefined, "interactive shell prompt");
    const command = new TextEncoder().encode("pwd\n");
    expect(terminal.input(id, command)).toMatchObject({ accepted: command.length, dropped: 0 });
    await waitFor(() => stripVTControlCharacters(displayed).split(/[\r\n]+/).includes(project.path) || undefined,
      "project directory in terminal output");
    expect(directWire.length).toBeGreaterThan(1);
    expect(directWire.every(text => !text.includes(f.project.path))).toBe(true);

    const checkAfterRemount = async (marker: "shown" | "switched") => {
      expect(terminal.getSnapshot().tabs.find(tab => tab.id === id)?.inputNotice).not.toBe("clear_input");
      const line = new TextEncoder().encode(`printf '${marker}\\n' >> .terminal-view-marker; printf 'PTY-%s\\n' ${marker}\n`);
      expect(terminal.input(id, line).accepted).toBe(line.length);
      await waitFor(() => displayed.includes(`PTY-${marker}`) || undefined, `PTY executes a command after ${marker}`);
    };
    const beforeHide = liveAttachments;
    terminal.setPanelVisible(false);
    unmount();
    terminal.setPanelVisible(true);
    unmount = mountSink(id);
    await waitForReattach(id, beforeHide);
    await checkAfterRemount("shown");

    const other = terminal.add();
    if (!other.ok) throw new Error(other.reason);
    unmount();
    await waitFor(() => terminal.getSnapshot().tabs.find(tab => tab.id === other.id)?.state === "live" || undefined, "other tab live");
    const beforeSwitch = liveAttachments;
    terminal.focus(id);
    mountSink(id);
    await waitForReattach(id, beforeSwitch);
    await checkAfterRemount("switched");
    terminal.close(other.id);
    expect(await Bun.file(join(project.path, ".terminal-view-marker")).text()).toBe("shown\nswitched\n");

    const paste = "0123456789abcdef".repeat(2560);
    writeFileSync(join(project.path, "terminal-idle-reader.sh"), `set -e
stty raw -echo
printf 'ready for paste\n'
while [ ! -f .terminal-read ]; do sleep 0.02; done
dd bs=1 count=${paste.length} 2>/dev/null
printf 'paste complete\n'
`);
    const startReader = new TextEncoder().encode("exec /bin/sh ./terminal-idle-reader.sh\n");
    expect(terminal.input(id, startReader)).toMatchObject({ accepted: startReader.length, dropped: 0 });
    await until(() => displayed.includes("ready for paste\n"), 3000, "reader ready and paused");
    const beforeProbe = liveAttachments;
    const pasteBytes = new TextEncoder().encode(paste);
    expect(terminal.input(id, pasteBytes)).toMatchObject({ accepted: pasteBytes.length, dropped: 0 });
    await until(() => liveAttachments > beforeProbe, 7500, "default idle probe to replace the attachment");
    writeFileSync(join(project.path, ".terminal-read"), "");
    await until(() => displayed.includes(paste + "paste complete\n"), 4000, "exact paste after idle probe");

    const writerRow = async () => (await source.machines()).find(row => row.id === f.machine.device);
    const previousInstance = machine.terminalInstance;
    await firstDaemon.bosund.stop();
    firstDaemon.store.close();
    await waitFor(async () => (await writerRow())?.online === false || undefined, "old writer offline");
    const oldInput = new TextEncoder().encode("printf 'old\\n' >> .terminal-restart-marker\n");
    expect(terminal.input(id, oldInput)).toMatchObject({ accepted: 0, reason: "not_live" });
    terminal.close(id);

    withholdInventory = true;
    await f.bosund(writer);
    machine = await waitFor(async () => {
      const row = await writerRow();
      if (row?.online && delayedDiscovery.length) return row;
    }, "new writer present while signed inventory is delayed");
    expect(machine.terminalInstance).toBeUndefined();
    const fresh = terminal.add();
    if (!fresh.ok) throw new Error(`First terminal after restart failed: ${fresh.reason}`);
    tabId = fresh.id;
    expect(terminal.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    expect(terminal.input(fresh.id, oldInput)).toMatchObject({ accepted: 0, reason: "not_live" });
    expect(terminal.getSnapshot().tabs[0]?.inputNotice).toBe("not_sent");
    expect(await Bun.file(join(project.path, ".terminal-restart-marker")).exists()).toBe(false);
    // In split mode inventory can also arrive before direct traffic is ready.
    const relay = live["relay"];
    const directAvailable = relay.directAvailable.bind(relay);
    const attemptsBeforeInventory = openAttempts;
    relay.directAvailable = () => false;
    withholdInventory = false;
    for (const event of delayedDiscovery) accountSocket!.onmessage?.call(accountSocket!, event);
    machine = await waitFor(async () => {
      const row = await writerRow();
      if (row?.terminalInstance && row.terminalInstance !== previousInstance) return row;
    }, "new verified terminal instance");

    await waitFor(() => (openAttempts > attemptsBeforeInventory && terminal.getSnapshot().tabs[0]?.state === "reconnecting") || undefined,
      "first terminal attempted while the live route is unavailable");
    relay.directAvailable = directAvailable;
    displayed = "";
    terminal.attachSink(fresh.id, {
      write(data) { displayed += new TextDecoder().decode(data); }, reset() { displayed = ""; }, gap() {},
    });
    await waitFor(() => /[#$] $/.test(stripVTControlCharacters(displayed)) || undefined, "first new PTY prompt");
    const marker = new TextEncoder().encode("printf 'once\\n' >> .terminal-restart-marker; printf 'PTY-%s\\n' reached\n");
    const apply = store.applyProjection.bind(store);
    const releaseRecord = Promise.withResolvers<void>();
    let projecting = false;
    store.applyProjection = async batch => {
      if (batch.records?.some(record => record.threadId === threadId)) {
        projecting = true;
        await releaseRecord.promise;
      }
      return apply(batch);
    };
    // A real signed history record can be pending on the account connection
    // while the PTY remains available on the direct route.
    const message = source.sendMessage(threadId, "Signed history update during terminal input");
    void message.catch(() => {});
    try {
      await waitFor(() => projecting || undefined, "signed thread record awaiting local commit");
      expect(relay.threadLive(threadId)).toBe(false);
      expect(terminal.input(fresh.id, marker)).toMatchObject({ accepted: marker.length, dropped: 0 });
      expect(terminal.getSnapshot().tabs[0]).toMatchObject({ state: "live" });
      expect(await Bun.file(join(project.path, ".terminal-restart-marker")).exists()).toBe(false);
    } finally {
      releaseRecord.resolve();
      store.applyProjection = apply;
    }
    await waitFor(() => displayed.includes("PTY-reached") || undefined, "new PTY executes marker");
    expect(await Bun.file(join(project.path, ".terminal-restart-marker")).text()).toBe("once\n");
    await message;

    writeFileSync(join(project.path, "terminal-identity-fixture.sh"), `set -e
stty -echo
printf 'READY-FIXTURE\\n'
while [ ! -f .terminal-middle ]; do sleep 0.01; done
printf 'MIDDLE-FIXTURE\\n'
while IFS= read -r received && [ "$received" != "finish-fixture" ]; do
  printf '%s\\n' "$received" >> .terminal-identity-input
  printf 'TAIL-FIXTURE\\n'
done
stty echo
`);
    const launch = new TextEncoder().encode("/bin/sh ./terminal-identity-fixture.sh\n");
    expect(terminal.input(fresh.id, launch)).toMatchObject({ accepted: launch.length });
    await waitFor(() => displayed.includes("READY-FIXTURE") || undefined, "terminal output fixture ready");
    const beforeSettings = liveAttachments;
    // The native split client configures private routing even when no LAN route
    // is selected. Its readiness query then goes false during an identity save.
    const routes = new PrivateDirectRoutes({
      account: f.account, device: identity.deviceId, sign: () => { throw new Error("unexpected private probe"); },
      ready: device => identity.isLiveRelayPeer(device), hasInventory: () => false,
      openSocket: async () => { throw new Error("unexpected private socket"); }, initiallyUnconfirmedPermission: false,
      budget: new DirectQueueBudget(), requestToken: () => false, sendRelay: () => false,
      routeChanged() {}, onUnavailable() {}, onFrame: () => false,
    });
    relay.directAvailable = device => routes.available(device, directAvailable(device));
    writeFileSync(join(project.path, ".terminal-middle"), "");
    const settingsInput = new TextEncoder().encode("identity-input-once\n");
    const settingsMarker = () => Bun.file(join(project.path, ".terminal-identity-input"));
    try {
      await waitFor(() => pendingSetting !== undefined || undefined, "identity write started after a verified output frame");
      expect(identity.status).toBe("list_behind");
      expect(directAvailable(machine.id)).toBe(true);
      expect(relay.directAvailable(machine.id)).toBe(false);
      expect(displayed.includes("MIDDLE-FIXTURE")).toBe(false);
      const beforeInput = directSent;
      expect(terminal.input(fresh.id, settingsInput)).toMatchObject({ accepted: settingsInput.length, dropped: 0 });
      expect(terminal.getSnapshot().tabs[0]?.state).toBe("live");
      expect(await settingsMarker().exists()).toBe(false);
      expect(directSent).toBe(beforeInput);
    } finally { settingsSaved.resolve(); }
    expect(await pendingSetting).toBeDefined();
    await waitFor(() => displayed.includes("TAIL-FIXTURE") || undefined, "queued terminal input after the identity write");
    expect(displayed).toContain("MIDDLE-FIXTURE\r\nTAIL-FIXTURE");
    expect(await settingsMarker().text()).toBe("identity-input-once\n");
    expect(liveAttachments).toBe(beforeSettings);
    relay.directAvailable = directAvailable;
    routes.stop();
    terminal.input(fresh.id, new TextEncoder().encode("finish-fixture\n"));
    await waitFor(() => /[#$] $/.test(stripVTControlCharacters(displayed)) || undefined, "resumed terminal prompt");

    const directory = live["directory"];
    const connection = relay.connection.bind(relay);
    const isOnline = directory.isOnline.bind(directory);
    const readinessCases = {
      identity: () => {
        const synchronized = identity["synchronized"];
        identity["synchronized"] = false;
        return () => { identity["synchronized"] = synchronized; };
      },
      relay: () => {
        relay.connection = () => "reconnecting";
        return () => { relay.connection = connection; };
      },
      presence: () => {
        directory.isOnline = () => false;
        return () => { directory.isOnline = isOnline; };
      },
      inventory: () => {
        directory.presence(machine.id, false);
        directory.presence(machine.id, true);
        return () => { directory["awaitingTerminalInventory"].delete(machine.id); };
      },
      direct_route: () => {
        relay.directAvailable = () => false;
        return () => { relay.directAvailable = directAvailable; };
      },
    };
    for (const [reason, makeOffline] of Object.entries(readinessCases)) {
      const record = Promise.withResolvers<void>();
      let committing = false;
      store.applyProjection = async batch => {
        if (batch.records?.some(row => row.threadId === threadId && row.item.kind === "run" && row.item.status === "running")) {
          committing = true;
          await record.promise;
        }
        return apply(batch);
      };
      const turn = source.sendMessage(threadId, `Signed Codex update for ${reason}`);
      void turn.catch(() => {});
      try {
        await waitFor(() => committing || undefined, `Codex record pending for ${reason}`);
        expect(relay.threadLive(threadId)).toBe(false);
        const beforeWarnings = warn.mock.calls.length;
        const restore = makeOffline();
        try {
          terminal.input(fresh.id, oldInput);
          expect(warn.mock.calls.slice(beforeWarnings).flat()).toContain(`terminal link lost cause=offline offline=${reason}`);
          expect(terminal.getSnapshot().tabs[0]).toMatchObject({ state: "reconnecting", inputNotice: "clear_input" });
        } finally { restore(); }
      } finally {
        record.resolve();
        store.applyProjection = apply;
      }
      await turn;
      await waitFor(() => terminal.getSnapshot().tabs[0]?.state === "live" || undefined, `terminal reattached after ${reason}`);
      expect(terminal.input(fresh.id, Uint8Array.of(0x03)).accepted).toBe(1);
      await waitFor(() => terminal.getSnapshot().tabs[0]?.inputNotice === undefined || undefined, `interrupt admitted after ${reason}`);
      await waitFor(async () => !(await source.thread(threadId)).run || undefined, "completed Codex turn");
    }
    expect(await Bun.file(join(project.path, ".terminal-restart-marker")).text()).toBe("once\n");
    expect(await settingsMarker().text()).toBe("identity-input-once\n");

    terminal.close(fresh.id);
    const beforeReconnect = machine.terminalInstance;
    const retiredSocket = accountSocket;
    delayedDiscovery.length = 0;
    withholdInventory = true;
    retiredSocket!.close(1012, "fixture client reconnect");
    machine = await waitFor(async () => {
      const row = await writerRow();
      if (accountSocket !== retiredSocket && row?.online && delayedDiscovery.length) return row;
    }, "client reconnected while signed inventory is delayed");
    expect(machine.terminalInstance).toBeUndefined();
    const reopened = terminal.add();
    if (!reopened.ok) throw new Error(`First terminal on client reconnect failed: ${reopened.reason}`);
    tabId = reopened.id;
    expect(terminal.getSnapshot().tabs[0]?.state).toBe("reconnecting");
    expect(terminal.input(reopened.id, oldInput)).toMatchObject({ accepted: 0, reason: "not_live" });
    withholdInventory = false;
    for (const event of delayedDiscovery) accountSocket!.onmessage?.call(accountSocket!, event);
    machine = await waitFor(async () => {
      const row = await writerRow();
      if (row?.terminalInstance === beforeReconnect) return row;
    }, "verified inventory after client reconnect");
    displayed = "";
    terminal.attachSink(reopened.id, {
      write(data) { displayed += new TextDecoder().decode(data); }, reset() { displayed = ""; }, gap() {},
    });
    await waitFor(() => /[#$] $/.test(stripVTControlCharacters(displayed)) || undefined, "first PTY after client reconnect");
    const reconnectMarker = new TextEncoder().encode("printf 'reconnected\\n' >> .terminal-restart-marker; printf 'PTY-%s\\n' reconnected\n");
    expect(terminal.input(reopened.id, reconnectMarker)).toMatchObject({ accepted: reconnectMarker.length, dropped: 0 });
    await waitFor(() => displayed.includes("PTY-reconnected") || undefined, "reconnected PTY executes marker");
    expect(await Bun.file(join(project.path, ".terminal-restart-marker")).text()).toBe("once\nreconnected\n");

    const input = (text: string) => terminal.input(reopened.id, new TextEncoder().encode(text));
    const prefix = "printf 'truncated\\n' >> .terminal-a2-";
    expect(input(prefix).accepted).toBe(prefix.length);
    await waitFor(() => displayed.includes(prefix) || undefined, "prefix already reached the real shell");
    const priorAttachments = liveAttachments;
    live["terminals"]!.disconnect();
    await waitForReattach(reopened.id, priorAttachments);
    expect(terminal.getSnapshot().tabs[0]?.inputNotice).toBe("clear_input");
    expect(input("short\n").accepted).toBe(0);
    expect(input("paste\x03\n").accepted).toBe(0);
    expect(input("\n").accepted).toBe(0);
    expect(await Bun.file(join(project.path, ".terminal-a2-short")).exists()).toBe(false);
    expect(input("\x03").accepted).toBe(1);
    await waitFor(() => terminal.getSnapshot().tabs[0]?.inputNotice === undefined || undefined, "interrupt admitted");
    const full = "printf 'once\\n' >> .terminal-a2-full; printf 'A2-%s\\n' done\n";
    expect(input(full).accepted).toBe(full.length);
    await waitFor(() => displayed.includes("A2-done") || undefined, "complete command executes after interrupt");
    expect(await Bun.file(join(project.path, ".terminal-a2-full")).text()).toBe("once\n");
    expect(await Bun.file(join(project.path, ".terminal-a2-short")).exists()).toBe(false);
  } finally {
    warn.mockRestore();
    if (tabId) tabs?.close(tabId);
    tabs?.dispose();
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 25_000);

test("Codex plans and async questions project separately from the signed native answer", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const keys = f.client.keys;
  const sensitivePrompt = "Which native operation?";
  let live: LiveSession | undefined;
  try {
    const argv = [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"), "question-delivery"];
    const { store: daemon } = await f.bosund({
      openAdapter: async (_info, config) => openCodexAdapter({ ...config, argv }),
    });
    const thread = await f.createThread("codex");
    f.client.disconnect();
    const secrets = new Map([
      ["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)],
    ]);
    let saved: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; }, async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return saved; }, async setSetting(_account, _key, value) { saved = value; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    const source = live.source;
    live.start();
    await waitFor(async () => (await source.threads()).find(summary => summary.id === thread), "verified Codex thread");
    const timeline = async (id: string) => (await source.timeline(thread, 20)).find(row => row.item.id === id)?.item;

    await source.sendMessage(thread, "Show the arithmetic checklist and ask which operation to test");
    const plan = await waitFor(() => timeline("plan:turn-fixture-1"), "native checklist in the timeline");
    expect(plan).toMatchObject({ kind: "plan", steps: [
      { text: "Check the arithmetic fixture", status: "running" }, { text: "Verify the result", status: "pending" },
    ] });
    const followUp = await waitFor(() => timeline("question:async-input:0"), "async question in the timeline");
    expect(followUp).toMatchObject({ kind: "question", state: "unanswered", questions: [
      { prompt: "Which operation?", options: [{ label: "Addition" }, { label: "Multiplication" }] },
    ] });
    const asyncRecord = daemon.item(thread, followUp.id);
    expect(asyncRecord).toMatchObject({ status: "completed", data: { delivery: "follow_up", answer: null },
      native: { provider: "codex", thread: "thread-fixture", turn: "turn-fixture-1", item: "async-input" } });
    expect(asyncRecord!.native).not.toHaveProperty("requestId");
    await expect(source.answer(thread, followUp.id, { [followUp.id]: { selected: ["Addition"], other: null, note: null } }))
      .rejects.toMatchObject({ code: "stale_question" });
    expect(daemon.items(thread, "run")).toHaveLength(1);

    await source.sendMessage(thread, "Exercise the separate live reverse RPC");
    const native = await waitFor(
      () => daemon.items(thread, "question", "waiting").find(row => row.native?.requestId === 479),
      "waiting question tied to the reverse RPC",
    );
    const waiting = await waitFor(() => timeline(native.item), "native question in the client");
    expect(waiting).toMatchObject({ kind: "question", state: "waiting", questions: [
      { id: "operation", prompt: sensitivePrompt, options: [{ label: "Addition" }, { label: "Multiplication" }] },
    ] });
    expect(native).toMatchObject({ native: { provider: "codex", thread: "thread-fixture", turn: "turn-fixture-2", item: "native-input" },
      data: { request: native.item, bind: expect.any(String), answer: null } });
    const selection = { operation: { selected: ["Multiplication"], other: null, note: null } };
    await source.answer(thread, native.item, selection);
    const answered = await waitFor(async () => {
      const item = await timeline(native.item);
      return item?.kind === "question" && item.state === "answered" ? item : undefined;
    }, "settlement after the native reply");
    expect(answered.answer).toEqual({ operation: { selected: ["Multiplication"], other: null } });
    expect(daemon.item(thread, native.item)).toMatchObject({
      status: "completed", native: { requestId: 479 },
      data: { request: native.item, bind: native.data.bind, answer: selection, resolution: { by: keys.device } },
    });
    await expect(source.answer(thread, native.item, selection)).rejects.toMatchObject({ code: "stale_question" });
    expect(daemon.items(thread, "user_message")).toHaveLength(2);
    expect(daemon.items(thread, "run")).toHaveLength(2);
    const wire = [...f.relay.store.page(thread, 0, 0, 200, f.account)].map(row => row.envelope).join("\n");
    expect(wire).toContain('"ct"');
    expect(wire).not.toContain(sensitivePrompt);
    expect(wire).not.toContain("Multiplication");
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
});

test.each(["registered project", "scratch"] as const)(
  "the offline first message for a %s resumes twice and deduplicates a lost signed result", async kind => {
  const scratch = kind === "scratch";
  const f = await fixture({ signedRelay: true, pageSize: 1 });
  const reader = f.client.keys;
  const list = f.client.list;
  const target: NewThread = scratch ? { machineId: f.peer.device, projectId: null, runtime: "codex" }
    : { machineId: f.peer.device, projectId: f.project.id, runtime: "codex" };
  const text = "private first message after offline creation";
  const secure = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  const acceptFrame = testFrameReplayStore();
  const sqlitePath = join(f.dir, "client-first-message.sqlite");
  const native = useNativeStore ? await openNativeClientStore() : undefined;
  let fallback = native ? undefined : new SqliteProjection(sqlitePath);
  let live: LiveSession | undefined;
  let failCommit = false;
  let lostResult = false;
  const outgoing: string[] = [];
  const start = async () => {
    const projection = native?.store ?? fallback!;
    const save = projection.setSetting.bind(projection);
    const load = projection.getSetting.bind(projection);
    const settings = {
      getSetting: load,
      async setSetting(account: string | null, key: string, value: unknown) {
        if (failCommit && key.startsWith("commands.first-message.") &&
            Array.isArray((value as { entries?: unknown[] })?.entries) && (value as { entries: unknown[] }).entries.length === 0) {
          lostResult = true;
          throw new Error("fixture lost the disk commit before acknowledging the reply");
        }
        await save(account, key, value);
      },
    };
    const store = new Proxy(projection, {
      get(target, key) {
        if (key === "getSetting") return settings.getSetting;
        if (key === "setSetting") return settings.setSetting;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: { ...settings,
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, value) { secure.set(key, value); } },
    });
    const session = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = data => { if (typeof data === "string") outgoing.push(data); return send(data); };
        return socket;
      },
    });
    live = session;
    session.start();
    const journal = new FirstMessageJournal(settings, { account: f.account, deviceId: reader.device });
    await waitFor(() => session.source.connection() === "connected" ? true : undefined, "first-message client ready");
    return { session, journal };
  };
  const reopen = async () => {
    live?.stop();
    live = undefined;
    if (native) await native.reopen();
    else { fallback?.close(); fallback = new SqliteProjection(sqlitePath); }
  };
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, list, true);
  try {
    // A secondary fixture writer otherwise creates its state directory with the default mode.
    if (scratch) mkdirSync(join(f.dir, f.peer.device), { mode: 0o700 });
    const material = committedAccountKey(f.account, f.accountMaterial);
    for (const to of [
      ...[reader, f.machine, f.peer].map(device => ({ id: device.device, box: device.box.publicKey })),
      { id: f.account, box: list.accountKeys.rbox },
    ]) {
      const grant = buildGrant(material, to, reader, list);
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(message => message.t === "granted" && message.to === to.id), 3000, "account grant");
    }
    const activation = keyActiveEntry(list, deviceSigner(reader), material.key, Date.now());
    list.append(activation);
    await f.client.publish(activation);
    await peer.connect();
    peer.ws!.send(JSON.stringify(buildDiscovery({ account: f.account, author: f.peer, seq: 1, accountKey: material,
      inventory: { name: "Offline writer", at: Date.now(), runtimes: [{ id: "codex", loggedIn: true }],
        ...(scratch ? { scratchThreads: true } : { projects: [{ id: f.project.id, name: "Offline project" }] }) },
    })));
    await until(() => peer.inbox.some(message => message.t === "disc_stored"), 3000, "offline inventory");
    peer.disconnect();
    f.client.disconnect();

    const first = await start();
    if (scratch) {
      await waitFor(async () => (await first.session.source.machines()).find(machine =>
        machine.id === f.peer.device && machine.scratchThreads === true), "offline scratch capability");
      expect(await first.session.source.projectSource!.projects()).toEqual([]);
    } else {
      await waitFor(async () => (await first.session.source.projectSource!.projects()).find(project => project.machineId === f.peer.device),
        "offline project inventory");
    }
    let queued = false;
    let submissionFailure: unknown;
    let prepared: { thread: string; item?: string } | undefined;
    const submitted = first.session.source.startProjectThread(target, text, () => { queued = true; }, value => {
      expect(queued).toBe(false);
      prepared = value;
    })
      .catch(error => { submissionFailure = error; });
    await until(() => queued || submissionFailure !== undefined, 3000, "relay retained offline creation");
    if (submissionFailure) throw submissionFailure;
    const [initial] = await first.journal.list();
    expect(initial).toMatchObject({ phase: "create", machineId: f.peer.device, projectId: target.projectId, text });
    expect(prepared).toMatchObject({ thread: initial!.thread, item: expect.any(String) });
    await native?.verifyCiphertext(text);
    await reopen();
    await submitted;

    failCommit = true;
    const resumed = await start();
    const writer = await f.bosund({ machine: f.peer, ...(scratch && { projects: new StaticProjectRegistry([]) }) });
    await until(() => lostResult, 3000, "first-message result arrived but could not be persisted");
    expect(await resumed.journal.list()).toEqual([expect.objectContaining({ phase: "send",
      createId: initial!.createId, sendId: initial!.sendId })]);
    expect(writer.store.items(initial!.thread, "user_message").filter(item => item.data.text === text)).toHaveLength(1);
    const sawAck = () => outgoing.map(line => JSON.parse(line)).some(message => message.t === "ack" &&
      message.id === resultCommandId({ id: initial!.sendId, from: reader.device, to: f.peer.device }));
    expect(sawAck()).toBe(false);

    await reopen();
    failCommit = false;
    const final = await start();
    await waitFor(async () => (await final.journal.list()).length === 0 ? true : undefined, "signed result committed after restart");
    await until(sawAck, 3000, "committed result acknowledged");
    expect(writer.store.threads().map(row => row.thread)).toEqual([initial!.thread]);
    expect(writer.store.items(initial!.thread, "user_message").filter(item => item.data.text === text)).toHaveLength(1);
    const requests = outgoing.map(line => JSON.parse(line)).filter(frame => frame.t === "cmd");
    expect(new Set(requests.map(frame => frame.id))).toEqual(new Set([initial!.createId, initial!.sendId]));
    if (scratch) {
      expect(writer.store.scratchAllocations()).toBe(1);
      const creations = requests.filter(frame => frame.id === initial!.createId);
      expect(creations.length).toBeGreaterThan(1);
      for (const frame of creations) {
        const { ckpt, ...body } = openCommand(frame, { list, me: f.peer }).body;
        expect(body).toEqual({ op: "thread_create", thread: initial!.thread, nonce: initial!.nonce, project: null,
          runtime: "codex", mode: "approval_required" });
      }
    }
    expect(outgoing.join("\n")).not.toContain(text);
    await native?.verifyCiphertext(text);
  } finally {
    live?.stop();
    peer.disconnect();
    await native?.close();
    fallback?.close();
    await f.cleanup();
  }
}, { timeout: useNativeStore ? 180_000 : 15_000 });

test("the desktop signs and sends a scratch thread only to a writer advertising support", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const store = new SqliteProjection();
  const reader = f.client.keys;
  const settings = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  const outgoing: string[] = [];
  const incoming: string[] = [];
  let live: LiveSession | undefined;
  try {
    const daemon = await f.bosund({
      projects: new StaticProjectRegistry([]),
      discovery: { name: "Scratch writer", inventory: {
        async refreshRuntimes() { return []; },
        inventory: () => [], rateLimits: () => [], quotaSink: () => () => {},
        accountFor: () => "scratch-fixture",
      } },
    });
    f.client.disconnect();
    await peer.connect();
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        getSetting: store.getSetting.bind(store),
        setSetting: store.setSetting.bind(store),
        async acceptFrame(thread, author, boot, n, at, now) {
          return acceptFrame({ thread, author, boot, n, at, now });
        },
      },
      secureStore: {
        async get(key) { return settings.get(key) ?? null; },
        async set(key, value) { settings.set(key, value); },
      },
    });
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", ({ data }) => { if (typeof data === "string") incoming.push(data); });
        const send = socket.send.bind(socket);
        socket.send = raw => { if (typeof raw === "string") outgoing.push(raw); return send(raw); };
        return socket;
      },
    });
    const { source } = live;
    live.start();
    await waitFor(async () => (await source.machines()).find(machine =>
      machine.id === f.machine.device && machine.online && machine.scratchThreads === true), "verified scratch writer");
    expect(await source.projectSource!.projects()).toEqual([]);
    const input = { machineId: f.machine.device, projectId: null, runtime: "fake" } as const;

    const publishLegacy = (seq: number, malformed: Record<string, unknown>) => peer.ws!.send(JSON.stringify(buildDiscovery({
      account: f.account, author: f.peer, seq, accountKey: committedAccountKey(f.account, f.accountMaterial),
      inventory: { name: "Legacy writer " + seq, at: Date.now(), ...malformed },
    })));
    for (const [index, capability] of [{}, { scratchThreads: "true" }, { scratchThreads: 1 }].entries()) {
      const seq = index + 1;
      publishLegacy(seq, capability);
      const machine = await waitFor(async () => (await source.machines()).find(machine =>
        machine.id === f.peer.device && machine.name === "Legacy writer " + seq), "verified legacy inventory");
      expect(machine.scratchThreads).toBeUndefined();
      const legacy = { ...input, machineId: machine.id };
      await expect(source.createThread(legacy)).rejects.toMatchObject({ code: "unsupported_op" });
      await expect(source.startProjectThread(legacy, "not submitted")).rejects.toMatchObject({ code: "unsupported_op" });
    }
    for (const patch of [{ projectId: undefined }, { projectId: "/private/project" },
      { workspace: "shared" }, { base: "main" }, { worktree: true }, { path: "/private/project" }]) {
      const malformed = { ...input, ...patch } as NewThread;
      await expect(source.createThread(malformed)).rejects.toMatchObject({ code: "invalid" });
      if (!("projectId" in patch)) {
        await expect(source.startProjectThread(malformed, "not submitted")).rejects.toMatchObject({ code: "invalid" });
      }
    }
    const commands = () => outgoing.map(line => JSON.parse(line)).filter(frame => frame.t === "cmd");
    expect(commands()).toEqual([]);
    expect(daemon.store.scratchAllocations()).toBe(0);

    const thread = await source.createThread(input);
    const created = await waitFor(async () => (await source.threads()).find(row => row.id === thread), "verified scratch thread grant");
    // The live summary of the writer's real header: 临时目录, flagged, no path, no project id (§5.2.1).
    expect(created.location).toMatchObject({ project: "临时目录", scratch: true, path: "" });
    expect(created.location.projectId).toBeUndefined();
    expect((await source.thread(thread)).summary.location).toMatchObject({ project: "临时目录", scratch: true, path: "" });
    const text = "signed scratch first turn";
    await source.sendMessage(thread, text);
    await waitFor(async () => (await source.timeline(thread, 20)).find(({ item }) =>
      item.kind === "assistant" && item.md === "echo: " + text), "scratch reply");
    const local = daemon.store.thread(thread);
    expect(local).toMatchObject({ project: null, scratch: { pin: {}, token: expect.any(String) } });
    const { ckpt, nonce, ...create } = openCommand(commands()[0]!, { list: f.client.list, me: f.machine }).body;
    expect(ckpt).toEqual(f.client.list.checkpoint());
    expect(nonce).toBeString();
    expect(create).toEqual({ op: "thread_create", thread, project: null, runtime: "fake", mode: "approval_required" });
    const wire = [...outgoing, ...incoming].join("\n");
    for (const privateValue of [local!.cwd, text, "scratchThreads", "thread_create"]) expect(wire.includes(privateValue)).toBe(false);
  } finally {
    live?.stop();
    peer.disconnect();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test("verified project inventory routes the first task to the selected writer and queues its creation offline", async () => {
  const f = await fixture({ signedRelay: true, pageSize: 1 });
  const store = new SqliteProjection();
  const reader = f.client.keys;
  const dock = createDevice("machine");
  const list = f.client.list;
  const remote = "git.example.test/fixture/project";
  const projectId = "prj_fixture";
  const material = committedAccountKey(f.account, f.accountMaterial);
  const wire: string[] = [];
  const outgoing: string[] = [];
  const cwdByThread = new Map<string, string>();
  const runtime: RuntimeInventory = {
    id: "codex", name: "Codex", installed: true, version: "0.135.0", path: "/fixture/codex",
    login: "logged_in", accounts: [], health: { ok: true, checkedAt: 1, failure: null },
  };
  const inventory: DiscoveryInventory = {
    async refreshRuntimes() { return [runtime]; },
    inventory: () => [runtime], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "fixture-codex",
  };
  const openAdapter: AdapterFactory = async (info, config) => {
    cwdByThread.set(info.thread, config.cwd);
    return FakeRuntimeAdapter.open(config);
  };
  const dockSocket = new TestClient(dock, () => f.relay.port!, f.machine, list, true);
  let live: LiveSession | undefined;
  try {
    const addDock = addEntry(list, deviceSigner(reader), joinRequest(dock, f.account), Date.now());
    list.append(addDock);
    await f.client.publish(addDock);
    for (const to of [
      ...[reader, f.machine, f.peer, dock].map(device => ({ id: device.device, box: device.box.publicKey })),
      { id: f.account, box: list.accountKeys.rbox },
    ]) {
      const grant = buildGrant(material, to, reader, list);
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(message => message.t === "granted" && message.to === grant.to), 3000, "project inventory grant");
    }
    const openRegistry = async (name: string, gitRemote: string, legacy = false) => {
      const paths = bosunPaths(join(f.dir, name, "state"));
      const path = join(f.dir, name, "private-checkout-directory");
      await mkdir(path, { recursive: true });
      for (const args of [["init", "-q"], ["remote", "add", "origin", gitRemote]]) {
        const git = Bun.spawnSync(["git", "-C", path, ...args], { stderr: "pipe" });
        expect(git.exitCode).toBe(0);
      }
      if (legacy) {
        await mkdir(paths.home, { recursive: true });
        await Bun.write(projectsPath(paths), JSON.stringify({ projects: [{ id: projectId, path }] }));
      } else {
        await addProject(paths, path, projectId);
      }
      return { projects: new FileProjectRegistry(projectsPath(paths)), path };
    };
    const mini = await openRegistry("mini", `https://${remote}.git`);
    const peer = await openRegistry("peer", "git@git.example.test:fixture/project.git", true);
    const miniOptions = { projects: mini.projects, openAdapter, discovery: { name: "Fixture Mini", inventory } };
    const peerOptions = { machine: f.peer, projects: peer.projects, openAdapter, discovery: { name: "Fixture Peer", inventory } };
    const miniDaemon = await f.bosund(miniOptions);
    const peerDaemon = await f.bosund(peerOptions);
    // Signed relay has both machines' grants, but the account key is only committed.
    // A command round trip lets the machine process grant catch-up before activation.
    expect(await f.client.call({ op: "unsupported_fixture_op" })).toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
    const discoverySeq = () => miniDaemon.store.log.db.query("SELECT v FROM identity_state WHERE k = 'disc_seq'").get();
    expect(discoverySeq()).toBeNull();
    const activation = keyActiveEntry(list, deviceSigner(reader), material.key, Date.now());
    list.append(activation);
    await f.client.publish(activation);
    await dockSocket.connect();
    const dockInventory = { name: "Fixture Dock", at: Date.now(), runtimes: [{ id: "codex", loggedIn: true }], projects: [
      { id: "prj_dock", name: "Dock project", path: "/fixture/do-not-display", remote: "/fixture/local-remote" },
      { id: "/fixture/not-an-id", name: "Invalid project" },
    ] };
    dockSocket.ws!.send(JSON.stringify(buildDiscovery({ account: f.account, author: dock, seq: 1, accountKey: material, inventory: dockInventory })));
    await until(() => dockSocket.inbox.some(message => message.t === "disc_stored"), 3000, "dock inventory");
    dockSocket.disconnect();

    let saved: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const secrets = new Map([
      ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
    ]);
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        async getSetting() { return saved; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { saved = value; },
      },
      secureStore: { async get(key) { return secrets.get(key) ?? null; }, async set(key, value) { secrets.set(key, value); } },
    });
    f.client.disconnect();
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", event => wire.push(String(event.data)));
        const send = socket.send.bind(socket);
        socket.send = data => {
          if (typeof data === "string") { wire.push(data); outgoing.push(data); }
          return send(data);
        };
        return socket;
      },
    });
    const { source } = live;
    const projects = source.projectSource!;
    let changes = 0;
    const stop = projects.subscribeProjects!(() => changes++);
    live.start();
    const found = await waitFor(async () => {
      const rows = await projects.projects();
      return rows.length === 3 && rows.filter(row => row.remote === remote).length === 2 ? rows : undefined;
    }, "three project inventories and the migrated remote");
    expect(changes).toBeGreaterThan(0);
    expect(found).toContainEqual({
      id: "prj_dock", name: "Dock project", machineId: dock.device, remote: null, branch: null, runtimes: ["Codex"], lastUsedAt: null,
    });
    expect(found.every(row => row.path === undefined)).toBe(true);
    const newPath = join(f.dir, "new-local-project");
    await mkdir(newPath);
    const added = await new FileProjectRegistry(mini.projects.file).add(newPath);
    if (!added.ok) throw new Error(added.reason);
    await waitFor(async () => (await projects.projects()).find(row =>
      row.id === added.project.id && row.machineId === f.machine.device), "live registry addition");
    await mini.projects.remove(added.project.id);
    await waitFor(async () => (await projects.projects()).some(row =>
      row.id === added.project.id && row.machineId === f.machine.device) ? undefined : true, "live registry removal");
    expect(JSON.stringify(found)).not.toContain("/fixture/do-not-display");
    const ring = new Keyring(f.account);
    ring.add(material);
    const published = wire.map(line => JSON.parse(line)).filter(message => message.t === "disc" && message.author === f.machine.device);
    expect(openDiscovery(published.at(-1), { list, accountKeys: ring }).inventory.projects).toEqual([
      expect.objectContaining({ id: projectId, name: "private-checkout-directory", remote }),
    ]);

    const target = { machineId: f.machine.device, projectId, runtime: "codex" };
    await expect(source.startProjectThread({ ...target, projectId: mini.path }, "reject path")).rejects.toMatchObject({ code: "unknown_project" });
    await expect(source.startProjectThread({ ...target, runtime: "dsh" }, "reject runtime")).rejects.toMatchObject({ code: "unknown_project" });
    const first = await source.startProjectThread(target, "private online task");
    expect(first.message).toBe("accepted");
    await waitFor(async () => (await source.threads()).find(thread => thread.id === first.thread), "online thread projection");
    expect(cwdByThread.get(first.thread)).toBe(mini.path);
    expect(miniDaemon.store.thread(first.thread)?.project).toBe(projectId);
    expect(peerDaemon.store.thread(first.thread)).toBeNull();

    await peerDaemon.bosund.stop();
    peerDaemon.store.close();
    await waitFor(async () => (await source.machines()).find(machine => machine.id === f.peer.device && !machine.online), "offline peer");
    expect((await projects.projects()).find(row => row.machineId === f.peer.device)?.id).toBe(projectId);
    let peerQueued = false;
    const pending = source.startProjectThread({ ...target, machineId: f.peer.device }, "private offline task", () => { peerQueued = true; });
    const peerCommand = () => outgoing.map(line => JSON.parse(line)).find(message => message.t === "cmd" && message.to === f.peer.device);
    await until(() => !!peerCommand(), 3000, "offline creation sent");
    const command = openCommand(peerCommand(), { list, me: f.peer }).body;
    expect(command).toMatchObject({ op: "thread_create", project: projectId, runtime: "codex" });
    expect(command).not.toHaveProperty("cwd");
    expect(command).not.toHaveProperty("path");
    await until(() => wire.some(line => {
      const message = JSON.parse(line);
      return message.t === "queued" && message.id === peerCommand().id;
    }), 3000, "offline command queued by signed relay");
    await until(() => peerQueued, 3000, "client notified of relay queue");
    expect(outgoing.map(line => JSON.parse(line)).filter(message => message.t === "cmd" && message.to === f.peer.device)).toHaveLength(1);
    const concurrent = await source.startProjectThread(target, "another online task");
    expect(concurrent.message).toBe("accepted");
    expect(cwdByThread.get(concurrent.thread)).toBe(mini.path);
    const resumed = await f.bosund(peerOptions);
    const second = await pending;
    expect(second).toMatchObject({ thread: command.thread, message: "accepted" });
    await waitFor(async () => (await source.threads()).find(thread => thread.id === second.thread), "offline thread projection");
    expect(cwdByThread.get(second.thread)).toBe(peer.path);
    expect(resumed.store.thread(second.thread)?.project).toBe(projectId);
    expect(miniDaemon.store.thread(second.thread)).toBeNull();
    for (const secret of [projectId, remote, mini.path, peer.path, "private online task", "private offline task"]) {
      expect(wire.join("\n")).not.toContain(secret);
    }

    let dockQueued = false;
    const revoked = source.startProjectThread({ ...target, machineId: dock.device, projectId: "prj_dock" }, "revoked task",
      () => { dockQueued = true; }).catch(error => error);
    await until(() => dockQueued, 3000, "offline dock command queued");
    await f.client.connect();
    const revoke = revokeEntry(list, deviceSigner(reader), dock.device, Date.now());
    list.append(revoke);
    await f.client.publish(revoke);
    expect(await revoked).toMatchObject({ code: "expired" });
    await waitFor(async () => (await projects.projects()).every(row => row.machineId !== dock.device) || undefined, "revoked inventory removed");
    stop();
  } finally {
    dockSocket.disconnect();
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test(`LiveSession drives the daemon and catches up after a drop and a daemon restart (${useNativeStore ? "native SQLCipher" : "in-memory SQLite"})`, async () => {
  const f = await fixture({ signedRelay: true });
  // The harness client seeds the signed device list. LiveSession exclusively owns this client
  // identity's connection until the test deliberately takes it offline.
  f.client.disconnect();
  const memory = useNativeStore ? undefined : new SqliteProjection();
  let native: Awaited<ReturnType<typeof openNativeClientStore>> | undefined;
  let store: ProjectionStore;
  const events: DataEvent[] = [];
  const wire: string[] = [];
  const marker = "private-live-marker-2d71f";
  let socket: WebSocket | undefined;
  let networkAvailable = true;
  let settings: string | null = null;
  const acceptFrame = testFrameReplayStore();
  let session: LiveSession | undefined;

  const reader = f.client.keys;
  const secrets = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  async function openSession() {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return settings; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { settings = value; },
      },
    });
    const live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      minRetryMs: 20, maxRetryMs: 50, requestMetaHistory: true,
      openSocket(url) {
        if (!networkAvailable) throw new Error("simulated network outage");
        const next = new WebSocket(url);
        next.addEventListener("message", ({ data }) => wire.push(String(data)));
        const send = next.send.bind(next);
        next.send = data => {
          if (typeof data === "string") wire.push(data);
          return send(data);
        };
        socket = next;
        return next;
      },
    });
    live.source.subscribe(event => events.push(event));
    return live;
  }

  const sinks = new Map<string, AdapterConfig["sink"]>();
  const openAdapter: AdapterFactory = async (_, config) => {
    const adapter = await FakeRuntimeAdapter.open(config);
    f.adapters.push(adapter);
    sinks.set(config.thread, config.sink);
    return adapter;
  };

  try {
    if (useNativeStore) native = await openNativeClientStore();
    store = native?.store ?? memory!;
    const first = await f.bosund({ openAdapter });
    const live = session = await openSession();
    live.start();
    await until(() => live.source.connection() === "connected", 3000, "live client connected");
    expect(wire.map(text => JSON.parse(text).t)).toContain("auth");
    expect(wire.map(text => JSON.parse(text)).find(msg => msg.t === "hello")).toEqual({
      v: 0, t: "hello", account: f.account, device: reader.device, mode: "device",
    });
    const thread = await live.source.createThread({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });
    await waitFor(async () => (await live.source.threads()).find(item => item.id === thread), "granted thread");
    const metaClock = Date.now();
    await live.writeMeta(thread, { field: "title", value: `title ${marker}`,
      hlc: { dev: reader.device, wall: metaClock, n: 0 } });
    expect((await live.threadMeta(thread)).fields.title?.value).toBe(`title ${marker}`);
    await until(() => [...f.relay.store.metaFor(thread, f.account)].length === 1, 3000, "relay stored signed metadata");
    const sawReply = (md: string) => events.some(event => event.type === "item" && event.threadId === thread &&
      event.item.kind === "assistant" && event.item.md === md && !event.item.streaming);
    const waitForRunState = (generating: boolean) => waitFor(async () =>
      ((await live.source.thread(thread)).run !== null) === generating ? true : undefined, "projected run state");
    const reply = async (md: string) => {
      await until(() => sawReply(md), 3000, "durable assistant reply");
      await waitFor(async () => (await live.source.timeline(thread, 50))
        .find(entry => entry.item.kind === "assistant" && entry.item.md === md), "cached assistant reply");
    };

    await live.source.sendMessage(thread, `approve ${marker}`);
    const approval = await waitFor(async () => (await live.source.timeline(thread, 20))
      .find(row => row.item.kind === "approval" && row.item.state === "pending"), "approval card");
    await live.source.approve(thread, approval.item.id, "approve_once");
    await waitFor(async () => (await live.source.timeline(thread, 20)).find(row =>
      row.item.kind === "approval" && row.item.id === approval.item.id && row.item.state === "approved"), "applied approval");
    expect(first.store.item(thread, approval.item.id)?.data.resolution).toMatchObject({
      decision: "approve_once", by: reader.device,
    });
    await reply("done");
    await waitForRunState(false);
    const parentPatch = {
      item: "itm_live_diff", kind: "file_change", status: "completed", ts: Date.now(),
      data: { changes: [{ path: "src/sign.ts", diff: `@@ -40,2 +43,2 @@\n-old\n+${marker}\n keep\n` }] },
    } as const;
    sinks.get(thread)!.record(parentPatch);

    await live.source.sendMessage(thread, "hold for steer");
    await waitForRunState(true);
    await live.source.steer(thread, `mid-turn ${marker}`);
    await reply(`steered: mid-turn ${marker}`);
    await live.source.queue(thread, `queued ${marker}`);
    const deferred = await waitFor(async () => (await live.source.thread(thread)).queued.find(item =>
      item.text === `queued ${marker}`), "queued message");
    expect(f.adapters[0]!.delivered.some(item => item.text === deferred.text)).toBe(false);
    await live.source.steer(thread, "finish");
    await reply(`echo: queued ${marker}`);
    expect(f.adapters[0]!.delivered.map(item => item.text)).toEqual([
      `approve ${marker}`, "hold for steer", `mid-turn ${marker}`, "finish", `queued ${marker}`,
    ]);

    await waitForRunState(false);
    await live.source.sendMessage(thread, "hold for interrupt");
    const interrupted = await waitFor(() => f.adapters[0]?.activeRunId ?? undefined, "interruptible run");
    await waitForRunState(true);
    await live.source.interrupt(thread);
    await until(() => first.store.item(thread, interrupted)?.status === "interrupted", 3000, "daemon interrupted the run");
    await waitForRunState(false);

    const dropped = socket!;
    networkAvailable = false;
    dropped.close(4001);
    await until(() => live.source.connection() !== "connected", 3000, "socket drop observed");

    // A second client connection writes while LiveSession cannot reach the relay. The records must
    // be fetched by the original session's reconnect, not by remounting it or reusing delivered events.
    await f.client.connect();
    await f.client.fetchGrants();
    await f.follow(thread);
    const remoteMeta = buildThreadMeta({
      field: "title", value: `offline title ${marker}`, hlc: { dev: reader.device, wall: metaClock, n: 1 },
    }, { list: f.client.list, keyring: f.client.keyrings.get(thread)!, author: reader, headEpoch: 0 });
    f.client.ws!.send(JSON.stringify(remoteMeta));
    await until(() => [...f.relay.store.metaFor(thread, f.account)].length === 2, 3000, "relay stored metadata during disconnect");
    f.client.ws!.send(JSON.stringify({ ...remoteMeta, sig: b64u(new Uint8Array(64)) }));
    expect(await f.client.call({ op: "send", thread, text: `offline ${marker}`, delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.kind === "assistant_message" && body.data.text === `echo: offline ${marker}`, "offline reply");
    expect([...f.relay.store.metaFor(thread, f.account)]).toHaveLength(2);
    f.client.disconnect();
    expect(sawReply(`echo: offline ${marker}`)).toBe(false);
    networkAvailable = true;
    await reply(`echo: offline ${marker}`);
    await waitFor(async () => (await live.threadMeta(thread)).fields.title?.value === `offline title ${marker}`
      ? true : undefined, "caught up signed metadata");
    expect(socket).not.toBe(dropped);

    const nativeThread = first.store.thread(thread)!.nativeThread;
    expect(nativeThread).toBe(`fake_session_${thread}`);
    await until(() => f.adapters[0]!.activeRunId === null, 3000, "settled before daemon restart");
    await first.bosund.stop();
    first.store.close();
    const second = await f.bosund({ openAdapter });
    await live.source.sendMessage(thread, `resumed ${marker}`);
    await reply(`echo: resumed ${marker}`);
    expect(f.adapters).toHaveLength(2);
    expect(f.adapters[1]!.resumedFrom).toBe(nativeThread);
    expect(events.some(event => event.type === "delta" && event.threadId === thread)).toBe(true);

    await waitForRunState(false);
    const { index, hash, timestamp, run } = await waitFor(async () => {
      const item = (await live.source.timeline(thread, 50)).find(row => row.item.id === "itm_live_diff")?.item;
      return item?.kind === "worklog" ? item.diffs?.[0] : undefined;
    }, "selectable signed file change");
    const note = "> src/sign.ts\n> new L43 + " + marker + "\n> 就改这里，保留下一行";
    await live.source.sendDiffNotes({
      source: { thread, item: "itm_live_diff", index, hash, timestamp, run }, recipient: null,
      notes: [{ lines: [{ side: "new", number: 43, text: marker, type: "add" }], text: "就改这里，保留下一行" }],
    }, () => true);
    const replyInput = await waitFor(() => f.adapters[1]!.delivered.find(message => message.text === note), "diff note runtime input");
    expect(replyInput).toMatchObject({ origin: "user", from: reader.device });
    expect(second.store.item(thread, replyInput.item)?.data).toMatchObject({ text: note, origin: "user", from: reader.device });

    const child = await live.source.createThread({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });
    await waitFor(async () => (await live.source.threads()).find(item => item.id === child), "granted child thread");
    await live.source.sendMessage(child, "prepare child patch");
    await waitFor(() => sinks.get(child), "child adapter");
    const target = { item: "itm_live_task", task: "tsk_live", attempt: "tsk_live.a1", thread: child, machine: f.machine.device };
    const header = second.store.item(child, "itm_thread")!;
    // Inject the projected relationship while deliberately leaving this writer without a verified
    // follow-up capability. It must not receive the note through an ordinary child send.
    sinks.get(child)!.record({ ...header, ts: Date.now(), data: { ...header.data,
      parent: { thread, task: target.task, attempt: target.attempt } } });
    sinks.get(child)!.record({ ...parentPatch, item: "itm_child_diff" });
    sinks.get(thread)!.record({
      item: target.item, kind: "task", status: "completed", ts: Date.now(),
      data: { task: target.task, attempt: target.attempt, childThread: child, target: { machine: target.machine }, state: "done" },
    });
    await waitFor(async () => {
      const tasks = (await live.source.thread(thread)).summary.subtasks;
      const childRows = await live.source.timeline(child, 20);
      return tasks.some(item => item.id === target.item) && childRows.some(({ item }) => item.id === "itm_child_diff") ? true : undefined;
    }, "parent attempt and child diff in authenticated projection");
    const [childPatch] = await live.source.subtaskDiffs(thread, target);
    expect(childPatch?.item).toBe("itm_child_diff");
    const source = { ...childPatch!, thread: child, parent: { thread, attempt: target } };
    const lines = [{ side: "old", number: 40, text: "old", type: "del" }] as const;
    const childText = "Change this in the child";
    await expect(live.source.sendDiffNotes({ source, recipient: target, notes: [{ lines, text: childText }] }, () => true))
      .rejects.toMatchObject({ code: "unsupported_op" });
    expect(f.adapters[2]!.delivered.some(item => item.text.includes(childText))).toBe(false);
    const parentText = "Review this in the parent";
    await live.source.sendDiffNotes({ source, recipient: null, notes: [{ lines, text: parentText }] }, () => true);
    const expected = `> src/sign.ts\n> old L40 - old\n> ${parentText}`;
    const input = await waitFor(() => f.adapters[1]!.delivered.find(item => item.text === expected), parentText);
    expect(input).toMatchObject({ origin: "user", from: reader.device });
    expect(f.adapters[2]!.delivered.some(item => item.text === expected)).toBe(false);

    // Recreate both identity and projection objects and read cached history before opening a
    // relay socket. The native fixture also closes and reopens the actual files in a fresh host.
    live.stop();
    if (native) await native.verifyCiphertext(marker);
    await native?.reopen();
    session = await openSession();
    const history = (await session.source.timeline(thread, 50)).filter(row =>
      row.item.kind === "assistant" && row.item.md === `echo: offline ${marker}`);
    expect(history).toHaveLength(1);
    const lastPage = await session.source.timeline(thread, 50);
    expect(lastPage.some(row => row.item.kind === "assistant" && row.item.md === `echo: resumed ${marker}`)).toBe(true);
    if (native) await native.verifyCiphertext(marker);
    else expect(memory!.filenames()).toEqual([""]);
    expect(settings ?? "").not.toContain(marker);
    const messages = wire.map(raw => JSON.parse(raw) as { t: string });
    for (const type of ["cmd", "rec", "frm", "meta"]) expect(messages.some(message => message.t === type)).toBe(true);
    for (const raw of wire) expect(raw).not.toContain(marker);
    expect(await Bun.file(join(f.dir, "relay.db")).exists()).toBe(true);
    for (const file of ["relay.db", "relay.db-wal", "relay.db-shm"]) {
      const db = Bun.file(join(f.dir, file));
      if (await db.exists()) expect(Buffer.from(await db.arrayBuffer()).includes(marker)).toBe(false);
    }
  } finally {
    session?.stop();
    memory?.close();
    try { await native?.close(); } finally { await f.cleanup(); }
  }
}, useNativeStore ? 300_000 : 20_000);

async function exerciseNativeComposerDraft(newer?: string) {
  const f = await fixture({ signedRelay: true });
  let native: Awaited<ReturnType<typeof openNativeClientStore>> | undefined;
  try {
    await f.bosund();
    const thread = await f.createThread();
    const original = "Original signed fixture message";
    const draft = "  #486 private draft\n保留空格  ";
    const key = `composer.draft.v1:${thread}`;
    expect((await f.client.call({ op: "send", thread, text: original, delivery: "new" })).outcome).toBe("accepted");
    const head = () => f.relay.store.metadata.head(f.account, thread);
    const initial = head();
    const config = {
      thread, account: f.account, url: relayUrl(f.relay.port!),
      signingKey: b64u(f.client.keys.sign.seed), encryptionKey: b64u(f.client.keys.box.secretKey),
    };
    native = await openNativeClientStore();
    const composer = native.composer;
    await composer.open(config);
    await waitFor(async () => {
      const state = await composer.state();
      return state.ready && state.messages.includes(original) ? state : undefined;
    }, "the existing signed thread is open");
    expect((await composer.state()).synced).toBe(false);
    await composer.type(draft);
    const store = native.store;
    await waitFor(async () => await store.getSetting(f.account, key) === draft || undefined, "encrypted draft commit");
    expect(await store.getSetting("other-fixture-account", key)).toBeNull();
    // Wait out the opt-in publisher's debounce while connected to the signed relay.
    await Bun.sleep(550);
    expect(head()).toEqual(initial);
    expect((await composer.state()).messages).toEqual([original]);
    await native.verifyCiphertext("#486 private draft");

    await native.reopen();
    await composer.open({ ...config, failSendOutcomeWrites: true });
    const reopened = await waitFor(async () => {
      const state = await composer.state();
      return state.ready && state.draft === draft ? state : undefined;
    }, "fresh native client restores the unsent draft");
    expect(reopened.messages).toEqual([original]);
    expect(reopened.synced).toBe(false);
    expect(head()).toEqual(initial);

    await composer.send(newer);
    const checkpoint = await store.getSetting(f.account, key) as {
      text: string; receipt?: string; recoveries?: { text: string; receipt: string }[];
    };
    const { receipt, text } = newer === undefined ? checkpoint : checkpoint.recoveries![0]!;
    expect(text).toBe(draft);
    if (newer !== undefined) {
      expect(checkpoint.text).toBe(newer);
      expect(checkpoint.receipt).toBeUndefined();
      expect((await composer.state()).draft).toBe(newer);
    }
    expect(receipt).toMatch(/^res_/);
    const receiptKey = `composer.draft.receipt.v1:${receipt}`;
    const pendingReceipt = await store.getSetting(f.account, receiptKey);
    expect(pendingReceipt).toMatchObject({ draftThread: thread });
    expect(pendingReceipt).not.toHaveProperty("outcome");
    expect(f.relay.store.pending(f.client.keys.device, Date.now(), f.account).some(row => row.id === receipt)).toBe(true);
    await native.reopen();
    await composer.open(config);
    const sent = await waitFor(async () => {
      const state = await composer.state();
      return state.ready && state.messages.includes(draft.trim()) ? state : undefined;
    }, "fresh client opens the thread after sending the draft");
    expect(sent.draft).toBe(newer ?? "");
    expect(sent.messages).toEqual([original, draft.trim()]);
    await waitFor(async () => (await store.getSetting(f.account, receiptKey) as { outcome?: string })?.outcome === "accepted" || undefined,
      "the authenticated mailbox replay commits the accepted receipt");
    await waitFor(async () => (await composer.state()).recoveries === 0 || undefined, "accepted text stays out of recovery");
    await composer.type("Fresh draft on the reopened thread");
    await waitFor(async () => await store.getSetting(f.account, key) === "Fresh draft on the reopened thread" || undefined, "the new edit is durable");
    expect(await store.getSetting("other-fixture-account", key)).toBeNull();
    await Bun.sleep(550);
    expect(head()).toEqual(initial);
  } finally {
    try { await native?.close(); } finally { await f.cleanup(); }
  }
}

test.skipIf(!useNativeStore)("the native composer restores an unsent draft and reconciles a sent draft after failed writes",
  () => exerciseNativeComposerDraft(), 300_000);
test.skipIf(!useNativeStore)("the native composer restores text edited during writer lookup and retires the older recovery copy",
  () => exerciseNativeComposerDraft("New text during writer lookup"), 300_000);

test("a second signed client resumes the device-labeled draft save and clear across reconnects", async () => {
  const f = await fixture({ signedRelay: true });
  const author = f.client.keys;
  const peer = createDevice("client");
  const cleanup: (() => void)[] = [];

  async function open(device: typeof author, thread: string) {
    const store = new SqliteProjection();
    cleanup.push(() => store.close());
    const secrets = new Map([
      ["device-signing-key", b64u(device.sign.seed)],
      ["device-encryption-key", b64u(device.box.secretKey)],
    ]);
    let settings: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secrets.get(key) ?? null; }, async set(key, value) { secrets.set(key, value); } },
      localStore: {
        async getSetting() { return settings; },
        async setSetting(_account, _key, value) { settings = value; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    let socket: WebSocket | undefined;
    let online = true;
    const resumes: MetaStreamCursor[] = [];
    const liveTips: MetaStreamCursor[] = [];
    let overlay: Extract<DataEvent, { type: "thread-meta" }>["metadata"];
    const live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, minRetryMs: 20, maxRetryMs: 50,
      openSocket(url) {
        if (!online) throw new Error("fixture offline");
        const next = new WebSocket(url);
        const send = next.send.bind(next);
        next.send = raw => {
          const message = JSON.parse(String(raw));
          if (message.t === "sub" && message.thread === thread && message.metaResume) {
            resumes.push(message.metaResume.after);
          }
          send(raw);
        };
        next.addEventListener("message", event => {
          const message = JSON.parse(String(event.data));
          if (message.t === "meta_live" && message.thread === thread) liveTips.push(message.meta);
        });
        socket = next;
        return next;
      },
    });
    const unsubscribe = live.source.subscribe(event => {
      if (event.type === "thread-meta" && event.threadId === thread) overlay = event.metadata;
    });
    cleanup.push(() => { unsubscribe(); live.stop(); });
    live.start();
    await until(() => liveTips.length > 0, 3000, "signed client live metadata");
    return {
      live, overlay: () => overlay,
      async disconnect() {
        online = false;
        socket!.close(4001);
        await until(() => live.source.connection() === "reconnecting", 3000, "client offline");
      },
      async reconnect(from: MetaStreamCursor, through: MetaStreamCursor) {
        const count = liveTips.length;
        online = true;
        await until(() => liveTips.length > count, 3000, "resumed live metadata");
        expect(resumes.at(-1)).toEqual(from);
        expect(liveTips.at(-1)).toEqual(through);
      },
    };
  }

  try {
    const add = addEntry(f.client.list, deviceSigner(author), joinRequest(peer, f.account), Date.now());
    f.client.list.append(add);
    await f.client.publish(add);
    await f.bosund();
    const thread = await f.createThread();
    const writer = await open(author, thread);
    const reader = await open(peer, thread);
    const head = () => f.relay.store.metadata.head(f.account, thread);

    await writer.live.writeMeta(thread, { field: "title", value: "Shared thread", hlc: { dev: author.device, wall: Date.now(), n: 0 } });
    await until(() => reader.overlay()?.title === "Shared thread", 3000, "initial durable metadata");
    const initialTip = head();
    await reader.disconnect();

    const draft = { text: "Draft from the other device", refs: [], attachments: [] };
    await writer.live.source.publishDraft!(thread, draft);
    await until(() => head().seq === initialTip.seq + 1, 3000, "signed draft saved");
    const savedTip = head();
    await reader.reconnect(initialTip, savedTip);
    await until(() => reader.overlay()?.syncedDraft?.text === draft.text, 3000, "saved remote draft preview");
    expect(reader.overlay()?.syncedDraft).toEqual({
      device: `设备 …${author.device.slice(-8)}`, text: draft.text, refs: 0, attachments: 0,
    });
    await reader.disconnect();

    await writer.live.source.publishDraft!(thread, null);
    await until(() => head().seq === savedTip.seq + 1, 3000, "signed draft cleared");
    await reader.reconnect(savedTip, head());
    await until(() => reader.overlay()?.title === "Shared thread" && reader.overlay()?.syncedDraft === undefined,
      3000, "cleared remote draft preview");
    expect(reader.overlay()).toEqual({ title: "Shared thread" });
    expect((await reader.live.threadMeta(thread)).fields[`draft:${author.device}`]?.value).toBeNull();

    // Rename, pin and the read position are signed edits from one client that the other client sees.
    const read = (await writer.live.source.timeline(thread, 1))[0]?.position ?? { epoch: 0, seq: 1 };
    await writer.live.source.setThreadTitle!(thread, "Renamed thread");
    await writer.live.source.setThreadPinned!(thread, true);
    await writer.live.source.setThreadReadUpTo!(thread, { epoch: read.epoch, seq: read.seq });
    await until(() => reader.overlay()?.title === "Renamed thread" && reader.overlay()?.pinned === true &&
      reader.overlay()?.readUpTo?.seq === read.seq, 3000, "rename, pin and read position");
    expect(reader.overlay()).toEqual({ title: "Renamed thread", pinned: true, readUpTo: { epoch: read.epoch, seq: read.seq } });
    // The same or an older position is never signed again: the field only moves forward.
    const signed = head();
    await writer.live.source.setThreadReadUpTo!(thread, { epoch: read.epoch, seq: read.seq });
    await writer.live.source.setThreadReadUpTo!(thread, { epoch: read.epoch, seq: Math.max(0, read.seq - 1) });
    expect(head()).toEqual(signed);
    // A title over 200 code points is refused before anything is signed.
    await expect(writer.live.source.setThreadTitle!(thread, "字".repeat(201))).rejects.toMatchObject({ code: "too_large" });
    expect(head()).toEqual(signed);

    // Ticket and workStatus are signed encrypted edits that sync across clients and clear to null.
    await writer.live.source.setThreadTicket!(thread, "BOS-412");
    await writer.live.source.setThreadWorkStatus!(thread, "review");
    await until(() => reader.overlay()?.ticket === "BOS-412" && reader.overlay()?.workStatus === "review",
      3000, "ticket and workStatus sync");
    await writer.live.source.setThreadTicket!(thread, null);
    await writer.live.source.setThreadWorkStatus!(thread, "done");
    await until(() => reader.overlay()?.ticket === null && reader.overlay()?.workStatus === "done",
      3000, "ticket clear and workStatus update");
    await expect(writer.live.source.setThreadTicket!(thread, "   ")).rejects.toMatchObject({ code: "invalid" });
    await expect(writer.live.source.setThreadTicket!(thread, "A".repeat(65))).rejects.toMatchObject({ code: "too_large" });
  } finally {
    for (const close of cleanup.reverse()) close();
    await f.cleanup();
  }
}, 15_000);

test("the live source refreshes signed metadata across offline revocations, delayed grants and restart", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const peer = createDevice("client");
  const publisher = new TestClient(peer, () => f.relay.port!, f.machine, f.client.list, true);
  const owner = f.client.keys;
  const secrets = new Map([
    ["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)],
  ]);
  let settings: string | null = null;
  const acceptFrame = testFrameReplayStore();
  let live: LiveSession | undefined;
  let socket: WebSocket | undefined;
  let networkAvailable = true;
  let holdGrants = false;
  let releaseGrants: (() => void) | undefined;
  const received: Record<string, unknown>[] = [];
  const events: Extract<DataEvent, { type: "thread-meta" }>[] = [];
  async function open() {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return settings; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { settings = value; },
      },
    });
    const session = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, minRetryMs: 20, maxRetryMs: 50,
      openSocket(url) {
        if (!networkAvailable) throw new Error("simulated outage");
        const next = new WebSocket(url);
        const send = next.send.bind(next);
        next.send = data => {
          if (holdGrants && typeof data === "string" && JSON.parse(data).t === "grants") {
            releaseGrants = () => send(data);
          } else send(data);
        };
        next.addEventListener("message", event => received.push(JSON.parse(String(event.data))));
        socket = next;
        return next;
      },
    });
    session.source.subscribe(event => { if (event.type === "thread-meta") events.push(event); });
    session.start();
    return session;
  }
  async function disconnect() {
    networkAvailable = false;
    socket!.close(4001);
    await until(() => live!.source.connection() === "reconnecting");
    received.length = 0;
  }
  async function reconnect() {
    let initialOverlay: DataEvent[] | undefined;
    const unsubscribe = live!.source.subscribe(event => {
      if (event.type !== "connection" || event.state !== "connected") return;
      const replay: DataEvent[] = [];
      live!.source.subscribe(value => { if (value.type === "thread-meta") replay.push(value); })();
      initialOverlay = replay;
    });
    networkAvailable = true;
    try { return await waitFor(() => initialOverlay, "overlay replay at reconnect"); }
    finally { unsubscribe(); }
  }
  try {
    const add = addEntry(f.client.list, deviceSigner(owner), joinRequest(peer, f.account), Date.now());
    f.client.list.append(add);
    await f.client.publish(add);
    await f.bosund();
    const thread = await f.createThread();
    await publisher.connect();
    await publisher.fetchGrants();
    const keyring = publisher.keyrings.get(thread)!;
    live = await open();
    await waitFor(async () => (await live!.source.threads()).find(item => item.id === thread), "live thread");

    const metadata = () => events.findLast(event => event.threadId === thread)?.metadata;
    const baseWall = Date.now();
    await live.writeMeta(thread, { field: "title", value: "Original title", hlc: { dev: owner.device, wall: baseWall, n: 0 } });
    await until(() => metadata()?.title === "Original title");
    const checkpoint = (await live.source.timeline(thread, 1))[0]?.position ?? { epoch: 0, seq: 1 };
    const send = (update: MetaUpdate) => {
      const proof = buildThreadMeta(update, { list: publisher.list, keyring, author: peer, headEpoch: 0 });
      publisher.ws!.send(JSON.stringify(proof));
    };
    const hlc = { dev: peer.device, wall: baseWall + 1, n: 0 };
    send({ field: "pinned", value: true, hlc });
    send({ field: "archived", value: true, hlc });
    send({ field: "readUpTo", value: { epoch: checkpoint.epoch, seq: checkpoint.seq }, hlc });
    send({ field: `draft:${peer.device}`, value: { text: "Remote draft", refs: [], attachments: [] }, hlc });

    await until(() => metadata()?.syncedDraft?.text === "Remote draft" && metadata()?.archived === true && metadata()?.pinned === true);
    expect(metadata()).toEqual({
      title: "Original title", pinned: true, archived: true, readUpTo: { epoch: checkpoint.epoch, seq: checkpoint.seq },
      syncedDraft: { device: `设备 …${peer.device.slice(-8)}`, text: "Remote draft", refs: 0, attachments: 0 },
    });
    // Archive from this device: a remote `archived` with a newer clock (within the 5 minute bound) is visible here, and the new
    // edit's clock observes it, so the edit wins instead of being merged away by the field's last-writer rule.
    const remoteNewer = { dev: peer.device, wall: Date.now() + 60_000, n: 0 };
    send({ field: "archived", value: false, hlc: remoteNewer });
    await until(() => metadata()?.archived === false);
    await live.source.setThreadArchived!(thread, true);
    await until(() => metadata()?.archived === true);
    const archived = (await live.threadMeta(thread)).fields.archived!;
    expect(archived.value).toBe(true);
    expect(archived.hlc.dev).toBe(owner.device);
    expect(archived.hlc.wall).toBeGreaterThanOrEqual(remoteNewer.wall);

    const eligibleAt = Date.now() + 750;
    send({ field: "title", value: "Skewed title", hlc: { ...hlc, wall: eligibleAt + META_FUTURE_MS } });
    // No further wire traffic is needed to make the stored update eligible.
    await until(() => metadata()?.title === "Skewed title", 3000, "clock refresh");
    expect((await live.threadMeta(thread, eligibleAt - 1)).fields.title?.value).toBe("Original title");
    expect((await live.threadMeta(thread, eligibleAt)).fields.title?.value).toBe("Skewed title");

    await disconnect();
    expect(metadata()?.title).toBe("Skewed title");
    const revoke = revokeEntry(f.client.list, deviceSigner(owner), peer.device, Date.now());
    f.client.list.append(revoke);
    await f.client.publish(revoke);
    holdGrants = true;
    const replay = await reconnect();
    expect(replay).not.toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ title: "Skewed title" }) }));
    await until(() => metadata()?.title === "Original title", 3000, "revocation refresh before grant replay");
    expect(metadata()).toEqual({ title: "Original title", archived: true });
    expect(received.some(message => message.t === "grant")).toBe(false);
    holdGrants = false;
    expect(releaseGrants).toBeDefined();
    releaseGrants!();

    live.stop();
    events.length = 0;
    live = await open();
    await until(() => metadata()?.title === "Original title", 3000, "persisted proof after grants are recovered");
    expect(metadata()).toEqual({ title: "Original title", archived: true });
    expect((await live.source.thread(thread)).summary.id).toBe(thread);

    // The completed list sync must clear overlays even when the old writer's grant fails its cutoff check.
    await disconnect();
    const retired = revokeEntry(f.client.list, deviceSigner(owner), f.machine.device, Date.now());
    f.client.list.append(retired);
    await f.client.publish(retired);
    expect(await reconnect()).toEqual([]);
    await until(() => received.some(message => message.t === "discs_end"), 3000, "device, grant and discovery replay");
    expect(received.some(message => message.t === "grant" && message.scope === thread)).toBe(true);
    expect((await live.threadMeta(thread)).fields).toEqual({});
    expect(metadata()).toBeNull();
    expect((await live.source.thread(thread)).summary.id).toBe(thread);
  } finally {
    live?.stop();
    publisher.disconnect();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test("live metadata pauses on verified revocation and resumes after a writer grant and carry checkpoint", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  let live: LiveSession | undefined;
  let late: LiveSession | undefined;
  const lateStore = new SqliteProjection();
  try {
    const reader = f.client.keys;
    const removed = createDevice("client");
    const publish = async (entry: ReturnType<typeof addEntry> | ReturnType<typeof revokeEntry>) => {
      f.client.list.append(entry);
      await f.client.publish(entry);
    };
    await publish(addEntry(f.client.list, deviceSigner(reader), joinRequest(removed, f.account), Date.now()));

    const loadIdentity = async (device: typeof reader) => {
      let settings: string | null = null;
      const acceptFrame = testFrameReplayStore();
      const secrets = new Map([
        ["device-signing-key", b64u(device.sign.seed)], ["device-encryption-key", b64u(device.box.secretKey)],
      ]);
      return ClientIdentity.load({
        devJoin: { enabled: true, account: f.account },
        secureStore: {
          async get(slot) { return secrets.get(slot) ?? null; }, async set(slot, value) { secrets.set(slot, value); },
        },
        localStore: {
          async getSetting() { return settings; }, async setSetting(_account, _key, value) { settings = value; },
          async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        },
      });
    };
    const identity = await loadIdentity(reader);
    const first = await f.bosund();
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    live.start();
    await until(() => live!.source.connection() === "connected", 3000, "metadata client ready");
    const thread = await live.source.createThread({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });
    await waitFor(async () => (await live!.source.threads()).find(item => item.id === thread), "authenticated header");
    await until(() => first.store.uplink(thread).seq === 1, 3000, "genesis acknowledged");
    let n = 0;
    const wall = Date.now();
    const write = (value: string) => live!.writeMeta(thread, { field: "title", value, hlc: { dev: reader.device, wall, n: n++ } });
    await write("Original title");

    const unrelated = revokeEntry(f.client.list, deviceSigner(reader), f.peer.device, Date.now());
    await publish(unrelated);
    await until(() => identity.checkpoint()?.seq === unrelated.seq, 3000, "verified unrelated removal");
    await write("Unaffected top-level thread");
    await waitFor(async () => (await live!.threadMeta(thread)).fields.title?.value === "Unaffected top-level thread" || undefined,
      "verified prior metadata after live replay");
    await first.bosund.stop();
    first.store.close();

    const revoked = revokeEntry(f.client.list, deviceSigner(reader), removed.device, Date.now());
    await publish(revoked);
    await until(() => identity.checkpoint()?.seq === revoked.seq, 3000, "verified client removal");
    await expect(write("Blocked until rotation")).rejects.toMatchObject({ code: "rotation_pending" });
    expect((await live.threadMeta(thread)).fields.title?.value).toBe("Unaffected top-level thread");

    const restarted = await f.bosund();
    await until(() => restarted.identity.canWriteThread(thread), 3000, "writer cutover confirmed");
    await waitFor(async () => {
      const { cursors } = await store.threadState(thread);
      return cursors.find(value => (value as { epoch?: number }).epoch === 1);
    }, "applied replacement checkpoint");
    await write("After rotation");
    await waitFor(async () => (await live!.threadMeta(thread)).fields.title?.value === "After rotation" || undefined,
      "verified replacement metadata after live replay");
    await until(() => [...f.relay.store.metaFor(thread, f.account)].some(text => JSON.parse(text).key === "k2"),
      3000, "new-key metadata reached the relay");

    await f.client.fetchGrants();
    await restarted.bosund.stop();
    restarted.store.close();
    const enrolled = createDevice("client");
    await publish(addEntry(f.client.list, deviceSigner(reader), joinRequest(enrolled, f.account), Date.now()));
    const recipient = { id: enrolled.device, box: enrolled.box.publicKey };
    for (const { envelope } of f.relay.store.grantsFor(reader.device, { account: f.account, scope: thread })) {
      const key = openGrant(JSON.parse(envelope), { list: f.client.list, reader });
      f.client.ws!.send(JSON.stringify(buildGrant(key, recipient, reader, f.client.list)));
    }
    await until(() => f.client.inbox.filter(message => message.t === "granted" &&
      message.to === enrolled.device && message.scope === thread).length === 2, 3000, "sponsor's read grants");
    const lateIdentity = await loadIdentity(enrolled);
    late = new LiveSession({ identity: lateIdentity, store: lateStore, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    late.start();
    await waitFor(async () => (await lateStore.threadState(thread)).cursors.find(value =>
      (value as { epoch?: number }).epoch === 1), "later enrollee applies the checkpoint using the sponsor's grants");
    const writeLate = (value: string) => late!.writeMeta(thread, {
      field: "title", value, hlc: { dev: enrolled.device, wall, n: n++ },
    });
    await expect(writeLate("Sponsor cannot authorize writes")).rejects.toMatchObject({ code: "rotation_pending" });

    await f.bosund();
    await until(() => lateIdentity.recordContext(thread).keyring.writerGrantSequence("k2") !== undefined,
      3000, "restarted writer grants the active thread key to the later enrollee");
    await writeLate("Later reader can write under k2");
    await until(() => [...f.relay.store.metaFor(thread, f.account)].some(text => {
      const envelope = JSON.parse(text);
      return envelope.key === "k2" && envelope.author === enrolled.device;
    }), 3000, "signed metadata from the later enrollee");
  } finally {
    live?.stop();
    late?.stop();
    lateStore.close();
    store.close();
    await f.cleanup();
  }
});

test(`signed readers recover a revoked writer at the exact cutoff across carry (${useNativeStore ? "native SQLCipher" : "over 32 MiB with interrupted SQLite staging"})`, async () => {
  const f = await fixture({ signedRelay: true, pageSize: 2 });
  const sessions: LiveSession[] = [];
  const sockets = new Map<LiveSession, WebSocket>();
  const subscribeCursors = new Map<LiveSession, { thread: string; epoch: number; after: number }[]>();
  const closeStores: (() => void | Promise<void>)[] = [];
  const writer = f.machine.device;
  const reader = f.client.keys;
  const publish = async (entry: ReturnType<typeof addEntry> | ReturnType<typeof revokeEntry>) => {
    f.client.list.append(entry);
    await f.client.publish(entry);
  };
  const store = async () => {
    if (useNativeStore) {
      const native = await openNativeClientStore();
      closeStores.push(() => native.close());
      return native.store;
    }
    const sqlite = new SqliteProjection();
    closeStores.push(() => sqlite.close());
    return sqlite;
  };
  const readerOn = async (store: ProjectionStore) => {
    let settings: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const secrets = new Map([
      ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
    ]);
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; }, async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return settings; }, async setSetting(_account, _key, value) { settings = value; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    const session = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, minRetryMs: 20,
      openSocket: url => {
        const socket = new WebSocket(url);
        sockets.set(session, socket);
        const send = socket.send.bind(socket);
        socket.send = data => {
          if (typeof data === "string") {
            const request = JSON.parse(data);
            if (request.t === "sub") {
              const cursors = subscribeCursors.get(session) ?? [];
              cursors.push(request);
              subscribeCursors.set(session, cursors);
            }
          }
          send(data);
        };
        return socket;
      },
    });
    sessions.push(session);
    session.start();
    return session;
  };
  try {
    const removed = createDevice("client");
    await publish(addEntry(f.client.list, deviceSigner(reader), joinRequest(removed, f.account), Date.now()));
    const daemon = await f.bosund();
    const behindStore = await store();
    const aheadStore = await store();
    const behind = await readerOn(behindStore);
    const ahead = await readerOn(aheadStore);
    // The signed control socket publishes the revocations. Leave the record burst to the reconnecting readers.
    const { thread, nonce } = f.newThread();
    expect(await f.client.call({ op: "thread_create", thread, nonce, project: f.project.id,
      runtime: "fake", mode: "approval_required" })).toMatchObject({ outcome: "accepted" });
    const read = (session: LiveSession) => session.source.timeline(thread, 50);
    const aheadHead = async () => {
      const { cursors } = await aheadStore.threadState(thread) as { cursors: ProjectionCursor[] };
      return cursors.at(-1);
    };
    const body = (item: string, text: string) => ({ item, kind: "assistant_message" as const,
      status: "completed" as const, data: { text }, ts: Date.now() });
    const threadWriter = () => daemon.bosund.threads.get(thread)!.writer;
    const first = threadWriter().write(body("itm_pre_rotation", "before carry"));
    await waitFor(async () => (await read(behind)).find(row => row.item.id === "itm_pre_rotation"), "behind client's first record");
    await until(() => daemon.store.uplink(thread).seq === first.seq, 3000, "pre-rotation ACK");
    behind.stop();

    if (!useNativeStore) {
      const text = "x".repeat(600_000);
      let longHead = first;
      for (let version = 0; version < 46; version++) {
        longHead = threadWriter().write(body("itm_long_history", text + version));
      }
      // The writer's receipt says nothing about how much of the burst the reader has replayed.
      // Keep the ahead reader at the end of the old epoch before triggering the carry.
      await waitFor(async () => {
        if (daemon.store.uplink(thread).seq !== longHead.seq) return;
        const head = await aheadHead();
        if (head?.epoch === longHead.epoch && head.seq === longHead.seq) return head;
      }, "long history durably applied by the ahead reader", 45_000);
      let bytes = 0;
      for (const { envelope } of f.relay.store.page(thread, 0, 0, 200, f.account)) bytes += Buffer.byteLength(envelope);
      expect(bytes).toBeGreaterThan(32 * 1024 * 1024);
    }

    const revokeClient = revokeEntry(f.client.list, deviceSigner(reader), removed.device, Date.now());
    await publish(revokeClient);
    await until(() => daemon.identity.canWriteThread(thread) && daemon.store.uplink(thread).epoch === 1,
      3000, "carry checkpoint acknowledged");
    await f.client.fetchGrants();
    await until(() => f.client.keyrings.get(thread)?.get("k2") !== undefined, 3000, "writer's replacement grant");
    const kept = threadWriter().write(body("itm_kept", "at cutoff"));
    await waitFor(async () => (await read(ahead)).find(row => row.item.id === "itm_kept"), "ahead client receives cutoff record");
    const head = (await aheadHead())!;
    expect(head).toMatchObject({ epoch: 1, seq: kept.seq });
    const cutoff = cutoffFor(f.client.keyrings.get(thread)!, { epoch: head.epoch, seq: head.seq, hash: head.headHash });
    const tail = threadWriter().write(body("itm_unanchored", "after cutoff"));
    expect(tail.seq).toBeGreaterThan(cutoff.seq);
    await waitFor(async () => (await read(ahead)).find(row => row.item.id === "itm_unanchored"), "ahead client receives later relay record");

    const observedStage: { cursors?: unknown[] } = {};
    if (aheadStore instanceof SqliteProjection) {
      aheadStore.onStagedCursor = cursor => {
        if (cursor.epoch !== 0) return;
        delete aheadStore.onStagedCursor;
        void aheadStore.threadState(thread).then(({ cursors }) => {
          observedStage.cursors = cursors;
          sockets.get(ahead)?.close(4000, "interrupt staged cutoff");
        });
      };
    }
    await publish(revokeEntry(f.client.list, deviceSigner(reader), writer, Date.now(), [cutoff]));
    const resumed = await readerOn(behindStore);
    const fresh = await readerOn(await store());
    for (const session of [ahead, resumed, fresh]) {
      await waitFor(async () => {
        const view = await session.source.thread(thread);
        if (view.summary.writerRevoked && !view.summary.historyUnavailable) return view;
      }, "verified read-only history at the signed cutoff", 45_000);
      const items = (await read(session)).map(row => row.item.id);
      expect(items).toContain("itm_pre_rotation");
      expect(items).toContain("itm_kept");
      expect(items).not.toContain("itm_unanchored");
      expect((await session.source.thread(thread)).run).toBeNull();
    }
    if (!useNativeStore) {
      expect(observedStage.cursors?.at(-1)).toMatchObject({ epoch: 1, seq: tail.seq });
      expect(subscribeCursors.get(ahead)?.some(cursor => cursor.thread === thread && cursor.epoch === 0 && cursor.after > 0)).toBe(true);
    }
    const { cursors } = await aheadStore.threadState(thread) as { cursors: unknown[] };
    expect(cursors.at(-1)).toMatchObject({ epoch: cutoff.epoch, seq: cutoff.seq, headHash: cutoff.hash });
    expect(f.relay.store.head(thread, f.account)?.seq).toBe(tail.seq);
  } finally {
    for (const session of sessions) session.stop();
    for (const close of closeStores) await close();
    await f.cleanup();
  }
}, useNativeStore ? 300_000 : 120_000);

test("negotiated metadata resumes after an interrupted durable page and retries the original proof after a lost receipt", async () => {
  const f = await fixture({ signedRelay: true, pageSize: 2 });
  const path = join(f.dir, "metadata-client.sqlite");
  let store = new SqliteProjection(path);
  let settings: string | null = null, live: LiveSession | undefined, socket: WebSocket | undefined;
  const total = META_PAGE_ROWS * 2 + 3;
  let holdPage = true, holdFinal = false, loseReceipt = false, online = true;
  let releaseFinal: (() => void) | undefined;
  let sent: { raw: string; message: Record<string, unknown> }[] = [];
  let received: Record<string, unknown>[] = [];
  const recovery: string[] = [];
  const owner = f.client.keys;
  const secure = new Map([
    ["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)],
  ]);
  const acceptFrame = testFrameReplayStore();
  async function start() {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, val) { secure.set(key, val); } },
      localStore: {
        async getSetting() { return settings; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_a, _k, val) { settings = val; },
      },
    });
    const client = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, minRetryMs: 20, maxRetryMs: 40,
      onIssue: issue => { if (issue.code === "meta_recovery" && issue.thread) recovery.push(issue.thread); },
      openSocket(url) {
        if (!online) throw new Error("simulated connection loss");
        const next = new WebSocket(url);
        const send = next.send.bind(next);
        next.send = raw => {
          const message = JSON.parse(String(raw));
          sent.push({ raw: String(raw), message });
          if (holdPage && message.t === "meta_page_ack") {
            // Wrong subscription IDs cannot change the relay's waiting page.
            send(JSON.stringify({ ...message, id: b64u(new Uint8Array(16)) }));
          } else if (holdFinal && message.t === "meta_page_ack" && message.next.seq === total) {
            holdFinal = false;
            releaseFinal = () => send(raw);
          } else send(raw);
        };
        next.addEventListener("message", event => {
          const message = JSON.parse(String(event.data));
          received.push(message);
          if (loseReceipt && message.t === "meta_stored") {
            event.stopImmediatePropagation();
            online = false;
            next.close(4001);
          }
        });
        socket = next;
        return next;
      },
    });
    client.start();
    return client;
  }
  try {
    await f.bosund();
    const thread = await f.createThread();
    const journal = () => store.getSetting(f.account, `meta.resume.v0:${thread}`) as Promise<{
      cursor: MetaStreamCursor; pending: { text: string }[]; receipts: unknown[];
    } | null>;
    const hlc = { dev: owner.device, wall: Date.now(), n: 0 };
    for (let i = 0; i < total; i++) {
      const proof = buildThreadMeta({ field: "title", value: `seed ${i}`, hlc: { ...hlc, n: i } },
        { list: f.client.list, keyring: f.client.keyrings.get(thread)!, author: owner, headEpoch: 0 });
      f.client.ws!.send(JSON.stringify(proof));
    }
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === total);
    live = await start();
    await until(() => sent.some(({ message }) => message.t === "meta_page_ack"));
    const first = (await journal())!.cursor;
    expect(first.seq).toBe(META_PAGE_ROWS);
    expect(received.filter(message => message.t === "meta")).toHaveLength(META_PAGE_ROWS);
    expect(received.some(message => message.t === "meta_live")).toBe(false);
    expect(await f.client.call({ op: "send", thread, text: "record during metadata", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, item => item.kind === "assistant_message" && item.data.text === "echo: record during metadata", "late record");
    expect(received.some(message => message.t === "meta_live")).toBe(false);

    live.stop();
    store.close();
    f.client.disconnect();
    await f.restartRelay();
    await f.client.connect();
    store = new SqliteProjection(path);
    holdPage = false;
    holdFinal = true;
    sent = []; received = [];
    live = await start();
    await until(() => releaseFinal !== undefined, 3000, "terminal metadata ACK");
    const priorTail = received.filter(message => message.t === "rec").length;
    expect(await f.client.call({ op: "send", thread, text: "record before live", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, item => item.kind === "assistant_message" && item.data.text === "echo: record before live", "record during final metadata ACK");
    expect(received.filter(message => message.t === "rec")).toHaveLength(priorTail);
    releaseFinal!();
    await until(() => received.some(message => message.t === "meta_live"), 3000, "metadata handoff");
    const request = sent.find(({ message }) => message.t === "sub" && message.thread === thread)!.message;
    expect(request.metaResume).toEqual(expect.objectContaining({ after: first }));
    expect(received.filter(message => message.t === "meta")).toHaveLength(total - META_PAGE_ROWS);
    expect((await journal())?.cursor.seq).toBe(total);
    expect((await live.threadMeta(thread)).fields.title?.value).toBe(`seed ${total - 1}`);
    expect((await live.source.timeline(thread, 25)).some(row => row.item.kind === "assistant" &&
      row.item.md === "echo: record during metadata")).toBe(true);
    const liveBoundary = received.findIndex(message => message.t === "meta_live");
    expect(received.slice(0, liveBoundary).filter(message => message.t === "rec").length).toBeGreaterThan(priorTail);
    expect((await live.source.timeline(thread, 25)).some(row => row.item.kind === "assistant" &&
      row.item.md === "echo: record before live")).toBe(true);

    loseReceipt = true;
    expect(live.source.publishDraft).toBeDefined();
    const draftField = `draft:${owner.device}` as const;
    const draft = { text: "uncertain draft", refs: [], attachments: [] };
    await live.source.publishDraft!(thread, draft);
    await until(() => !online);
    const original = sent.find(({ message }) => message.t === "meta")!.raw;
    const journalSync = new ThreadMetadataSync(f.account, store, () => { throw new Error("receipt does not open proofs"); });
    await journalSync.receipt(thread, { digest: EMPTY_META_CURSOR.hash, at: f.relay.store.metadata.head(f.account, thread) });
    expect((await journal())?.pending).toEqual([expect.objectContaining({ text: original })]);
    expect(f.relay.store.metadata.head(f.account, thread).seq).toBe(total + 1);
    live.stop();
    store.close();
    await f.restartRelay();
    store = new SqliteProjection(path);
    loseReceipt = false;
    online = true;
    sent = []; received = [];
    live = await start();
    await waitFor(async () => (await journal())?.pending.length === 0 ? true : undefined, "matching duplicate receipt");
    expect(sent.filter(({ message }) => message.t === "meta").map(({ raw }) => raw)).toEqual([original]);
    expect(received.find(message => message.t === "meta_stored")).toMatchObject({ duplicate: true });
    expect(f.relay.store.metadata.head(f.account, thread).seq).toBe(total + 1);
    expect((await live.threadMeta(thread)).fields[draftField]?.value).toEqual(draft);

    const eligibleAt = Date.now() + 10_000;
    const readPosition = { epoch: 0, seq: 1 };
    await live.writeMeta(thread, { field: "readUpTo", value: readPosition, hlc: { ...hlc, wall: eligibleAt + META_FUTURE_MS } });
    await waitFor(async () => (await journal())?.cursor.seq === total + 2 ? true : undefined, "signed read position");
    expect((await live.threadMeta(thread, eligibleAt - 1)).fields.readUpTo).toBeUndefined();
    expect((await live.threadMeta(thread, eligibleAt)).fields.readUpTo?.value).toEqual(readPosition);
    live.stop();
    store.close();
    store = new SqliteProjection(path);
    sent = []; received = [];
    live = await start();
    await until(() => received.some(message => message.t === "meta_live"), 3000, "handoff after clock rollback");
    expect((await live.threadMeta(thread, eligibleAt - 1)).fields.readUpTo?.value).toEqual(readPosition);

    await live.source.publishDraft!(thread, null);
    await waitFor(async () => (await journal())?.cursor.seq === total + 3 ? true : undefined, "signed draft clear");
    const clear = (await live.threadMeta(thread)).fields[draftField]!;
    expect(clear.value).toBeNull();
    await live.writeMeta(thread, { field: draftField, value: draft, hlc });
    await waitFor(async () => (await journal())?.cursor.seq === total + 4 ? true : undefined, "stale draft replay");
    expect((await live.threadMeta(thread)).fields[draftField]).toEqual(clear);
    await expect(live.source.publishDraft!(thread, { ...draft, text: "é".repeat(32_769) }))
      .rejects.toMatchObject({ code: "too_large" });

    // Restore an older, internally valid relay prefix while keeping the advanced client cursor.
    await f.restartRelay(async () => {
      const db = new Database(join(f.dir, "relay.db"));
      try {
        db.transaction(() => {
          db.run("DELETE FROM meta WHERE n IN (SELECT row_id FROM meta_stream WHERE account = ? AND thread = ? AND seq > ?)", [f.account, thread, total]);
          db.run("DELETE FROM meta_stream WHERE account = ? AND thread = ? AND seq > ?", [f.account, thread, total]);
        })();
      } finally { db.close(); }
    });
    await until(() => recovery.includes(thread), 3000, "rollback warning");
    expect((await journal())?.cursor.seq).toBe(total + 4);
    expect((await live.source.thread(thread)).summary.id).toBe(thread);
    expect(socket).toBeDefined();
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 20_000);

test("metadata replay binds a sampled head across reconnect and a later advertised head", async () => {
  const f = await fixture({ signedRelay: true });
  const path = join(f.dir, "sampled-head.db");
  let store = new SqliteProjection(path);
  let live: LiveSession | undefined;
  let corruptFirstHead = true;
  const acknowledgements: number[] = [];
  const recovery: string[] = [];
  const owner = f.client.keys;
  const secure = new Map([
    ["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)],
  ]);
  let setting: string | null = null;
  const acceptFrame = testFrameReplayStore();
  async function start() {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, val) { secure.set(key, val); } },
      localStore: {
        async getSetting() { return setting; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_a, _k, val) { setting = val; },
      },
    });
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      onIssue: issue => { if (issue.code === "meta_recovery" && issue.thread) recovery.push(issue.thread); },
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = raw => {
          const message = JSON.parse(String(raw));
          if (message.t !== "meta_page_ack") return send(raw);
          acknowledgements.push(message.next.seq);
          if (!corruptFirstHead) return send(raw);
        };
        socket.addEventListener("message", event => {
          const message = JSON.parse(String(event.data));
          if (!corruptFirstHead || message.t !== "meta_page_end" || message.head.hash === EMPTY_META_CURSOR.hash) return;
          event.stopImmediatePropagation();
          socket.dispatchEvent(new MessageEvent("message", {
            data: JSON.stringify({ ...message, head: { ...message.head, hash: EMPTY_META_CURSOR.hash } }),
          }));
        });
        return socket;
      },
    });
    live.start();
  }
  try {
    await f.bosund();
    const thread = await f.createThread();
    const prefixHead = META_PAGE_ROWS + 1;
    const journal = () => store.getSetting(f.account, `meta.resume.v0:${thread}`) as Promise<{
      cursor: MetaStreamCursor; sampledHeads: MetaStreamCursor[];
    } | null>;
    const publish = (n: number) => {
      const proof = buildThreadMeta({ field: "title", value: `title ${n}`, hlc: { dev: owner.device, wall: Date.now(), n } },
        { list: f.client.list, keyring: f.client.keyrings.get(thread)!, author: owner, headEpoch: 0 });
      f.client.ws!.send(JSON.stringify(proof));
    };
    for (let i = 0; i < prefixHead; i++) publish(i);
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === prefixHead);
    await start();
    await until(() => acknowledgements.length === 1, 3000, "first metadata ACK");
    expect((await journal())?.sampledHeads).toEqual([{ seq: prefixHead, hash: EMPTY_META_CURSOR.hash }]);
    expect((await journal())?.cursor.seq).toBe(META_PAGE_ROWS);

    live!.stop();
    store.close();
    publish(prefixHead);
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === prefixHead + 1);
    store = new SqliteProjection(path);
    corruptFirstHead = false;
    await start();
    await until(() => recovery.includes(thread), 3000, "contradictory sampled head warning");
    expect(acknowledgements).toEqual([META_PAGE_ROWS]);
    expect((await journal())?.cursor.seq).toBe(META_PAGE_ROWS);
    expect((await live!.threadMeta(thread)).fields.title?.value).toBe(`title ${META_PAGE_ROWS - 1}`);
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test("a restored relay refusing one metadata subscription does not block another thread", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const owner = f.client.keys;
  const secure = new Map([
    ["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)],
  ]);
  let setting: string | null = null;
  let live: LiveSession | undefined;
  const received: Record<string, unknown>[] = [];
  const subscriptions: string[] = [];
  const recovery: string[] = [];
  const acceptFrame = testFrameReplayStore();
  try {
    const daemon = await f.bosund();
    const refused = await f.createThread();
    const other = await f.createThread();
    const journal = (thread: string) => store.getSetting(f.account, `meta.resume.v0:${thread}`) as Promise<{ cursor: MetaStreamCursor } | null>;
    let n = 0;
    const publish = (thread: string, value: string) => {
      const proof = buildThreadMeta({ field: "title", value, hlc: { dev: owner.device, wall: Date.now(), n: n++ } },
        { list: f.client.list, keyring: f.client.keyrings.get(thread)!, author: owner, headEpoch: 0 });
      f.client.ws!.send(JSON.stringify(proof));
    };
    publish(refused, "verified before refusal");
    publish(other, "before reconnect");
    await until(() => [refused, other].every(thread => f.relay.store.metadata.head(f.account, thread).seq === 1));
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, val) { secure.set(key, val); } },
      localStore: {
        async getSetting() { return setting; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_a, _k, val) { setting = val; },
      },
    });
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, minRetryMs: 40, maxRetryMs: 50,
      onIssue: issue => { if (issue.code === "meta_recovery" && issue.thread) recovery.push(issue.thread); },
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = raw => {
          const message = JSON.parse(String(raw));
          if (message.t === "sub" && message.metaResume) subscriptions.push(message.thread);
          send(raw);
        };
        socket.addEventListener("message", event => received.push(JSON.parse(String(event.data))));
        return socket;
      },
    });
    live.start();
    await until(() => received.filter(message => message.t === "meta_live").length === 2);
    const first = subscriptions[0]!;
    const second = first === refused ? other : refused;
    const title = (await live.threadMeta(first)).fields.title?.value;
    expect(title).toBeDefined();
    const prior = (await journal(first))?.cursor;

    // Keep both in-memory thread keyrings, but restore the relay without the first recipient grant.
    await daemon.bosund.stop();
    await f.restartRelay(async () => {
      const db = new Database(join(f.dir, "relay.db"));
      try { db.run("DELETE FROM grants WHERE scope = ? AND recipient = ?", [first, owner.device]); }
      finally { db.close(); }
    });
    received.length = 0;
    await until(() => received.some(message => message.t === "meta_live" && message.thread === second), 3000, "second handoff after refusal");
    expect(subscriptions.slice(2)).toEqual([first, second]);
    expect(received).toContainEqual({ v: 0, t: "error", code: "wrong_account", thread: first });
    expect(recovery).toEqual([first]);
    expect((await journal(first))?.cursor).toEqual(prior);
    expect((await live.threadMeta(first)).fields.title?.value).toBe(title);
    await live.writeMeta(second, { field: "title", value: "after reconnect", hlc: { dev: owner.device, wall: Date.now(), n: n++ } });
    await waitFor(async () => (await journal(second))?.cursor.seq === 2 ? true : undefined, "second thread live metadata");
    expect((await live.threadMeta(second)).fields.title?.value).toBe("after reconnect");
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test("metadata rotation suspends publication until an applied checkpoint and reissues only a committed old proof receipt", async () => {
  const f = await fixture({ signedRelay: true });
  const client = f.client;
  const owner = client.keys;
  const writer = new TestClient(f.machine, () => f.relay.port!, f.machine, client.list, true);
  const parentWriter = new TestClient(f.peer, () => f.relay.port!, f.machine, client.list, true);
  const parent = newThreadDescriptor(f.account, f.peer.device);
  const removed = createDevice("client");
  const enrollee = createDevice("client");
  const ungranted = new TestClient(enrollee, () => f.relay.port!, f.machine, client.list, true);
  const retryPath = join(f.dir, "rotation-metadata.db");
  let retryStore = new SqliteProjection(retryPath);
  const enrolleeStore = new SqliteProjection();
  let retrySession: LiveSession | undefined;
  let enrolleeSession: LiveSession | undefined;
  const { thread, nonce } = f.newThread();
  const receiptId = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const state = new Map<string, string>([["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)]]);
  let identitySetting: string | null = null;
  const acceptFrame = testFrameReplayStore();
  const identity = await ClientIdentity.load({
    devJoin: { enabled: true, account: f.account },
    secureStore: { async get(key) { return state.get(key) ?? null; }, async set(key, value) { state.set(key, value); } },
    localStore: {
      async getSetting() { return identitySetting; },
      async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      async setSetting(_a, _k, value) { identitySetting = value; },
    },
  });
  const syncIdentity = () => identity.syncDeviceList(async (_account, after) => ({
    entries: client.list.entries.slice(after), head: client.list.checkpoint(),
  }));
  const send = (message: unknown) => client.ws!.send(JSON.stringify(message));
  async function waitMessage(from: number, type: string) {
    return waitFor(() => client.inbox.slice(from).find(message => message.t === type && message.thread === thread), type);
  }
  try {
    const joined = addEntry(client.list, deviceSigner(owner), joinRequest(removed, f.account), Date.now());
    client.list.append(joined);
    await client.publish(joined);
    const daemon = await f.bosund();
    expect(await client.call({ op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake", mode: "approval_required" }))
      .toMatchObject({ outcome: "accepted" });
    await f.follow(thread);
    await syncIdentity();
    const grant = [...f.relay.store.grantsFor(owner.device, { scope: thread, account: f.account })][0]!;
    await identity.acceptGrant(JSON.parse(grant.envelope));
    await parentWriter.connect();
    const parentGrant = buildGrant(commitThreadKey(newKey(parent.thread), parent, f.peer),
      { id: owner.device, box: owner.box.publicKey }, f.peer, client.list);
    parentWriter.ws!.send(JSON.stringify(parentGrant));
    await until(() => parentWriter.inbox.some(message => message.t === "granted" && message.scope === parent.thread));
    await identity.acceptGrant(parentGrant);
    const header = daemon.store.item(thread, "itm_thread")!;
    const childHeader = daemon.bosund.threads.get(thread)!.writer.write({
      ...header, data: { ...header.data, parent: { thread: parent.thread, task: "tsk_parent", attempt: "tsk_parent.a1" } },
    });
    await until(() => daemon.store.uplink(thread).seq === childHeader.seq);
    identity.requireMetaPublication(thread, 0, parent.thread);
    const update = (value: string, n: number): MetaUpdate => ({ field: "title", value, hlc: { dev: owner.device, wall: Date.now(), n } });
    const oldKey = openGrant(JSON.parse(grant.envelope), { list: client.list, reader: owner });
    const accepted = identity.signMeta(thread, 0, update("committed", 0));
    const neverAccepted = identity.signMeta(thread, 0, update("unsent", 1));
    const originalText = JSON.stringify(neverAccepted);
    const refusedDigest = metaEnvelopeDigest(new TextEncoder().encode(originalText));
    const head = f.relay.store.head(thread, f.account)!;
    const start = client.inbox.length;
    send({ v: 0, t: "sub", thread, epoch: head.epoch, after: head.seq, metaResume: { id: receiptId, after: EMPTY_META_CURSOR } });
    const first = await waitMessage(start, "meta_page_end");
    send({ v: 0, t: "meta_page_ack", thread, id: receiptId, next: first.next });
    await waitMessage(start, "meta_live");
    send(accepted);
    const original = await waitMessage(start, "meta_stored");
    expect(original).toMatchObject({ duplicate: false, at: { seq: 1 } });

    await daemon.bosund.stop();
    const revoke = revokeEntry(client.list, deviceSigner(owner), removed.device, Date.now());
    client.list.append(revoke);
    await client.publish(revoke);
    await syncIdentity();
    expect(() => identity.requireMetaPublication(thread, 0, null)).toThrow(/rotates/);
    await writer.connect();
    const next = commitThreadKey(newKey(thread, { key: "k2", fromEpoch: 1 }), { account: f.account, writer: f.machine.device, nonce }, f.machine);
    const replacement = buildGrant(next, { id: owner.device, box: owner.box.publicKey }, f.machine, client.list);
    writer.ws!.send(JSON.stringify(replacement));
    await until(() => writer.inbox.some(message => message.t === "granted" && message.scope === thread));
    await identity.acceptGrant(replacement);
    expect(() => identity.requireMetaPublication(thread, 0, parent.thread)).toThrow(/applied epoch/);
    const prior = f.relay.store.head(thread, f.account)!;
    const checkpoint = buildRecord({
      thread, epoch: 1, seq: 1, prev: prior.hash, threadKey: { id: next.key, key: next.secret },
      writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed },
      body: { item: "itm_rotation", kind: "snapshot", status: "completed", ts: Date.now(),
        data: { fromEpoch: 0, upToSeq: prior.seq, headHash: b64u(prior.hash), items: 0, state: { carry: true }, meta: { inline: [] } } },
    }).envelope;
    writer.ws!.send(JSON.stringify(checkpoint));
    await until(() => f.relay.store.head(thread, f.account)?.epoch === 1);
    identity.requireMetaPublication(thread, 1, null);

    const retry = client.inbox.length;
    send(accepted);
    expect(await waitMessage(retry, "meta_stored")).toMatchObject({ at: original.at, digest: original.digest, duplicate: true });
    send(neverAccepted);
    expect(await waitMessage(retry, "error")).toMatchObject({ code: "stale_key" });
    expect(f.relay.store.metadata.head(f.account, thread).seq).toBe(1);

    expect(client.inbox.find(message => message.t === "welcome")).toMatchObject({ metaResume: true, metaReject: true });
    expect(client.inbox.slice(retry).some(message => message.t === "meta_rejected")).toBe(false);
    const signedHead = f.relay.store.head(thread, f.account)!;
    const scope = client.inbox.length;
    const optIn = { id: b64u(crypto.getRandomValues(new Uint8Array(16))), after: original.at, reject: true };
    send({ v: 0, t: "sub", thread, epoch: signedHead.epoch, after: signedHead.seq, metaResume: optIn });
    const awaiting = await waitMessage(scope, "meta_page_end");
    send(accepted);
    send(neverAccepted);
    await until(() => client.inbox.slice(scope).filter(message => message.t === "error" && message.code === "wrong_account").length === 2);
    expect(client.inbox.slice(scope).some(message => message.t === "meta_stored" || message.t === "meta_rejected")).toBe(false);
    send({ v: 0, t: "meta_page_ack", thread, id: optIn.id, next: awaiting.next });
    await waitMessage(scope, "meta_live");
    const invalid = client.inbox.length;
    send({ ...neverAccepted, sig: b64u(new Uint8Array(64)) });
    expect(await waitMessage(invalid, "error")).toMatchObject({ code: "bad_signature" });
    const staged = newKey(thread, { key: "k3", fromEpoch: 2 });
    const future = client.inbox.length;
    send(buildMeta({
      thread, key: { id: staged.key, key: staged.secret },
      author: { deviceId: owner.device, signingSeed: owner.sign.seed }, update: update("staged", 2),
    }));
    expect(await waitMessage(future, "error")).toMatchObject({ code: "stale_key" });
    expect(client.inbox.slice(future).some(message => message.t === "meta_rejected")).toBe(false);
    const wrongAuthor = writer.inbox.length;
    writer.ws!.send(JSON.stringify(accepted));
    await until(() => writer.inbox.slice(wrongAuthor).some(message => message.t === "error" && message.code === "author_mismatch"));
    expect(writer.inbox.slice(wrongAuthor).some(message => message.t === "meta_stored" || message.t === "meta_rejected")).toBe(false);

    const retryJournal = () => new ThreadMetadataSync(f.account, retryStore, scope => identity.recordContext(scope));
    const journal = () => retryStore.getSetting(f.account, `meta.resume.v0:${thread}`) as Promise<{
      cursor: MetaStreamCursor; pending: { digest: string; text: string }[]; failed?: { digest: string; reason: "stale_key" }[];
    }>;
    const failure = { digest: refusedDigest, reason: "stale_key" } as const;
    await retryJournal().queue(thread, accepted);
    await retryJournal().queue(thread, neverAccepted);
    let socket: WebSocket;
    let subscription: Record<string, unknown>;
    let retryMessages: Record<string, unknown>[] = [];
    let sentProofs: string[] = [];
    const recovery: string[] = [];
    function startRetry(mode: "mixed" | "interrupted" | "lostReceipt" | "normal") {
      retryMessages = [];
      sentProofs = [];
      retrySession = new LiveSession({
        identity, store: retryStore, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
        onIssue: issue => { if (issue.code === "meta_recovery" && issue.thread) recovery.push(issue.thread); },
        openSocket(url) {
          socket = new WebSocket(url);
          const rawSend = socket.send.bind(socket);
          socket.send = raw => {
            const message = JSON.parse(String(raw));
            if (message.t === "sub" && message.thread === thread) subscription = message.metaResume;
            if (message.t === "meta") sentProofs.push(String(raw));
            rawSend(raw);
          };
          socket.addEventListener("message", event => {
            const message = JSON.parse(String(event.data));
            retryMessages.push(message);
            if (mode === "mixed" && message.t === "welcome" && message.metaReject === true) {
              event.stopImmediatePropagation();
              const { metaReject: _unadvertised, ...legacy } = message;
              socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(legacy) }));
            }
            if (mode === "lostReceipt" && message.t === "meta_stored" && message.thread === thread) {
              event.stopImmediatePropagation();
              socket.close(4000, "receipt lost after parent revocation");
            }
            if (mode === "interrupted" && message.t === "meta_rejected" &&
                message.id === subscription.id && message.digest === refusedDigest) {
              event.stopImmediatePropagation();
              socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ...message, id: receiptId }) }));
              socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ...message, digest: EMPTY_META_CURSOR.hash }) }));
            }
          });
          return socket;
        },
      });
      retrySession.start();
      return retrySession;
    }
    const absentProof = [expect.objectContaining({ digest: refusedDigest, text: originalText })];
    let resuming = startRetry("mixed");
    await until(() => retryMessages.some(message => message.t === "error" && message.code === "stale_key"));
    expect(subscription!).not.toHaveProperty("reject");
    expect(retryMessages).toContainEqual({ ...original, duplicate: true });
    expect(retryMessages.some(message => message.t === "meta_rejected")).toBe(false);
    await waitFor(async () => (await journal()).pending.length === 1 ? true : undefined, "duplicate receipt retirement");
    expect((await journal()).pending).toEqual(absentProof);
    expect((await journal()).failed).toBeUndefined();
    resuming.stop();

    resuming = startRetry("interrupted");
    await until(() => retryMessages.some(message => message.t === "meta_rejected" && message.digest === refusedDigest));
    expect(subscription!).toMatchObject({ reject: true });
    const rejection = { v: 0, t: "meta_rejected", thread, id: subscription!.id, ...failure };
    expect(retryMessages).toContainEqual(rejection);
    // A signed live page behind the two mismatched results gives the receive queue a barrier.
    send(identity.signMeta(thread, 1, { field: "pinned", value: true, hlc: { dev: owner.device, wall: Date.now(), n: 2 } }));
    await waitFor(async () => (await journal()).cursor.seq === 2 ? true : undefined, "signed page after mismatched outcomes");
    expect((await journal()).pending).toEqual(absentProof);
    expect((await journal()).failed).toBeUndefined();
    expect(sentProofs).toEqual([originalText]);
    resuming.stop();
    retryStore.close();
    retryStore = new SqliteProjection(retryPath);

    resuming = startRetry("normal");
    await waitFor(async () => (await journal()).failed?.length === 1 ? true : undefined, "durable failed edit");
    expect(subscription!).toMatchObject({ reject: true });
    expect(retryMessages).toContainEqual({ ...rejection, id: subscription!.id });
    expect(sentProofs).toEqual([originalText]);
    expect((await journal()).pending).toEqual([]);
    expect((await journal()).failed).toEqual([failure]);
    expect((await resuming.threadMeta(thread)).fields.title?.value).toBe("committed");
    resuming.stop();
    retryStore.close();
    retryStore = new SqliteProjection(retryPath);
    expect((await journal()).failed).toEqual([failure]);
    expect((await journal()).pending).toEqual([]);

    const beforeConflict = await journal();
    const at = extendMetaCursor(f.account, thread, beforeConflict.cursor, refusedDigest);
    await expect(retryJournal().receipt(thread, { digest: refusedDigest, at })).rejects.toMatchObject({ code: "meta_recovery" });
    await expect(retryJournal().apply(thread, {
      after: beforeConflict.cursor, next: at, head: at, rows: [{ digest: refusedDigest, at, envelope: neverAccepted }],
    }, 1)).rejects.toMatchObject({ code: "meta_recovery" });
    await expect(retryJournal().queue(thread, neverAccepted)).rejects.toMatchObject({ code: "stale_key" });
    expect(await journal()).toEqual(beforeConflict);

    const parentRevoke = revokeEntry(client.list, deviceSigner(owner), f.peer.device, Date.now());
    client.list.append(parentRevoke);
    await client.publish(parentRevoke);
    resuming = startRetry("lostReceipt");
    await until(() => retryMessages.some(message => message.t === "meta_live" && message.thread === thread));
    expect(identity.checkpoint()?.seq).toBe(parentRevoke.seq);
    expect((await resuming.source.thread(thread)).summary.parentThreadId).toBe(parent.thread);
    expect(identity.recordContext(parent.thread).keyring.writer).toBe(f.peer.device);
    identity.requireMetaPublication(thread, 1, parent.thread);
    identity.requireMetaPublication(thread, 1); // A later client may have no parent grant.
    expect(sentProofs).toEqual([]);
    await resuming.writeMeta(thread, { field: "pinned", value: false, hlc: { dev: owner.device, wall: Date.now(), n: 3 } });
    const lost = await waitFor(() => retryMessages.find(message => message.t === "meta_stored" && message.thread === thread),
      "receipt for fresh metadata after parent revocation");
    expect(sentProofs).toHaveLength(1);
    const freshProof = sentProofs[0]!;
    expect(JSON.parse(freshProof)).toMatchObject({ key: "k2" });
    expect(freshProof).not.toBe(originalText);
    expect((await journal()).pending).toEqual([expect.objectContaining({ digest: lost.digest, text: freshProof })]);
    resuming.stop();
    retryStore.close();
    retryStore = new SqliteProjection(retryPath);

    resuming = startRetry("normal");
    await waitFor(async () => (await journal()).pending.length === 0 ? true : undefined, "exact retry after parent revocation");
    expect(sentProofs).toEqual([freshProof]);
    expect(retryMessages).toContainEqual({ ...lost, duplicate: true });
    expect((await resuming.threadMeta(thread)).fields.pinned?.value).toBe(false);
    const delivered = retryMessages.find(message => message.t === "meta_stored")!;
    expect(delivered.digest).not.toBe(refusedDigest);
    socket!.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ ...rejection, id: subscription!.id, digest: delivered.digest }),
    }));
    await until(() => recovery.includes(thread), 3000, "contradiction after receipt and replay");
    expect((await journal()).failed).toEqual([failure]);
    expect((await journal()).cursor.seq).toBe(3);
    resuming.stop();

    // Pairing can re-grant the writer-committed keys while the writer is offline.
    const joinedLater = addEntry(client.list, deviceSigner(owner), joinRequest(enrollee, f.account), Date.now());
    client.list.append(joinedLater);
    await client.publish(joinedLater);
    await ungranted.connect();
    ungranted.ws!.send(JSON.stringify({ v: 0, t: "sub", thread, metaResume: {
      id: receiptId, after: EMPTY_META_CURSOR, reject: true,
    } }));
    await until(() => ungranted.inbox.some(message => message.t === "error" && message.code === "wrong_account"));
    ungranted.ws!.send(JSON.stringify(buildMeta({
      thread, key: { id: oldKey.key, key: oldKey.secret }, author: { deviceId: enrollee.device, signingSeed: enrollee.sign.seed },
      update: { field: "title", value: "ungranted", hlc: { dev: enrollee.device, wall: Date.now(), n: 0 } },
    })));
    await until(() => ungranted.inbox.some(message => message.t === "error" && message.code === "stale_key"));
    expect(ungranted.inbox.some(message => message.t === "meta_rejected" || message.t === "meta_stored")).toBe(false);
    ungranted.disconnect();
    const recipient = { id: enrollee.device, box: enrollee.box.publicKey };
    for (const material of [oldKey, next]) send(buildGrant(material, recipient, owner, client.list));
    await until(() => [...f.relay.store.grantsFor(enrollee.device, { scope: thread, account: f.account })].length === 2);
    const enrolleeKeys = new Map([
      ["device-signing-key", b64u(enrollee.sign.seed)], ["device-encryption-key", b64u(enrollee.box.secretKey)],
    ]);
    let enrolleeSetting: string | null = null;
    const acceptEnrolleeFrame = testFrameReplayStore();
    async function startEnrollee() {
      const pairedIdentity = await ClientIdentity.load({
        devJoin: { enabled: true, account: f.account },
        secureStore: { async get(key) { return enrolleeKeys.get(key) ?? null; }, async set(key, value) { enrolleeKeys.set(key, value); } },
        localStore: {
          async getSetting() { return enrolleeSetting; },
          async acceptFrame(thread, author, boot, n, at, now) { return acceptEnrolleeFrame({ thread, author, boot, n, at, now }); },
          async setSetting(_a, _k, value) { enrolleeSetting = value; },
        },
      });
      enrolleeSession = new LiveSession({ identity: pairedIdentity, store: enrolleeStore, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
      enrolleeSession.start();
      return { session: enrolleeSession, identity: pairedIdentity };
    }
    let late = await startEnrollee();
    await waitFor(async () => (await enrolleeStore.getSetting(f.account, `meta.resume.v0:${thread}`)) ? true : undefined,
      "sponsor re-granted history");
    expect((await late.session.threadMeta(thread)).fields.title?.value).toBe("committed");
    const enrolleeUpdate = (value: string, n: number): MetaUpdate => ({
      field: "title", value, hlc: { dev: enrollee.device, wall: Date.now(), n },
    });
    await expect(late.session.writeMeta(thread, enrolleeUpdate("still paused", 0))).rejects.toThrow(/rotates/);

    // The durable writer grant becomes available after the writer has confirmed the carry.
    const addedGrant = buildGrant(next, recipient, f.machine, client.list);
    writer.ws!.send(JSON.stringify(addedGrant));
    await until(() => [...f.relay.store.grantsFor(enrollee.device, { scope: thread, account: f.account })].length === 3);
    late.session.stop();
    late = await startEnrollee();
    await waitFor(() => {
      try { late.identity.requireMetaPublication(thread, 1, null); }
      catch (error) {
        if (["list_behind", "missing_key", "rotation_pending"].includes((error as { code: string }).code)) return;
        throw error;
      }
      return true;
    }, "writer grant restored from relay");
    await late.session.writeMeta(thread, enrolleeUpdate("writer-confirmed after restart", 1));
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === 4);
    await waitFor(async () => (await late.session.threadMeta(thread)).fields.title?.value === "writer-confirmed after restart" ? true : undefined,
      "the paired client publishes after the writer grant");
  } finally {
    enrolleeSession?.stop();
    retrySession?.stop();
    enrolleeStore.close();
    retryStore.close();
    ungranted.disconnect();
    parentWriter.disconnect();
    writer.disconnect();
    await f.cleanup();
  }
}, 15_000);

test("failed metadata edits free an active slot and retain bounded contradiction evidence", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  try {
    await f.bosund();
    const thread = await f.createThread();
    const { keys: author, list, keyrings } = f.client;
    const context = { list, keyring: keyrings.get(thread)!, author, headEpoch: 0 };
    const sync = new ThreadMetadataSync(f.account, store, () => context);
    const encode = new TextEncoder();
    const proofs = Array.from({ length: 33 }, (_, n) => buildThreadMeta({
      field: "title", value: `edit ${n}`, hlc: { dev: author.device, wall: Date.now(), n },
    }, context));
    for (const proof of proofs.slice(0, 32)) await sync.queue(thread, proof);
    await expect(sync.queue(thread, proofs[32]!)).rejects.toMatchObject({ code: "backpressure" });
    const [first, second, observed, receipted] = await sync.pending(thread);
    const failure = { digest: first!.digest, reason: "stale_key" } as const;
    await sync.reject(thread, failure);
    await sync.queue(thread, proofs[32]!);
    expect(await sync.pending(thread)).toHaveLength(32);
    expect((await sync.pending(thread))[0]).toEqual(second!);

    const seenAt = extendMetaCursor(f.account, thread, EMPTY_META_CURSOR, observed!.digest);
    await sync.apply(thread, { after: EMPTY_META_CURSOR, next: seenAt, head: seenAt,
      rows: [{ digest: observed!.digest, at: seenAt, envelope: proofs[2]! }] }, 0);
    await expect(sync.reject(thread, { digest: observed!.digest, reason: "stale_key" })).rejects.toMatchObject({ code: "meta_recovery" });
    const receiptAt = extendMetaCursor(f.account, thread, seenAt, receipted!.digest);
    await sync.receipt(thread, { digest: receipted!.digest, at: receiptAt });
    await expect(sync.reject(thread, { digest: receipted!.digest, reason: "stale_key" })).rejects.toMatchObject({ code: "meta_recovery" });

    const key = `meta.resume.v0:${thread}`;
    const state = await store.getSetting(f.account, key) as NonNullable<Batch["metaSync"]>[number]["value"];
    const failed = [failure, ...Array.from({ length: 1_023 }, (_, n) => ({
      digest: metaEnvelopeDigest(encode.encode(`retained failure ${n}`)), reason: "stale_key" as const,
    }))];
    await store.applyProjection({ metaSync: [{ account: f.account, thread, revision: state.revision,
      value: { ...state, revision: state.revision + 1, failed },
    }] });
    const capped = await store.getSetting(f.account, key);
    await expect(sync.reject(thread, { digest: second!.digest, reason: "stale_key" })).rejects.toMatchObject({ code: "meta_recovery" });
    await sync.reject(thread, failure);
    expect(await store.getSetting(f.account, key)).toEqual(capped);

    await sync.reject(thread, { digest: second!.digest, reason: "outcome_unknown" });
    const reopened = new ThreadMetadataSync(f.account, store, () => context);
    expect((await reopened.pending(thread)).some(proof => proof.digest === second!.digest)).toBe(false);
    const uncertain = await store.getSetting(f.account, key) as NonNullable<Batch["metaSync"]>[number]["value"];
    expect(uncertain.pending).toContainEqual({ ...second!, uncertain: true });
    expect(uncertain.failed).toEqual(failed);
    const fresh = buildThreadMeta({
      field: "title", value: "explicit fresh edit", hlc: { dev: author.device, wall: Date.now(), n: 33 },
    }, context);
    await reopened.queue(thread, fresh);
    expect((await reopened.pending(thread)).at(-1)?.text).toBe(JSON.stringify(fresh));
    await expect(reopened.reject(thread, { digest: second!.digest, reason: "stale_key" }))
      .rejects.toMatchObject({ code: "meta_recovery" });
  } finally {
    store.close();
    await f.cleanup();
  }
});

test("live client scopes attachments, record snapshots and pruned metadata and still reads legacy attachments", async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const objects = new Map<string, Uint8Array>();
  const f = await fixture({ signedRelay: true, deletionFixture: true, metaPrune: true, port, blobs: {
    uploadUrl: `https://127.0.0.1:${port}/v0/blobs/`,
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://objects.example/${key}`; },
    },
  } });
  const acceptFrame = testFrameReplayStore();
  const store = Object.assign(new SqliteProjection(), {
    async threadDeletionState() { return { after: 0, tombstones: [] }; },
    async commitThreadDeletions() { throw new Error("Unexpected tombstone"); },
    async acceptFrame(thread: string, author: string, boot: string, n: number, at: number, now: number) {
      return acceptFrame({ thread, author, boot, n, at, now });
    },
  });
  const requests: Record<string, unknown>[] = [];
  const scopeFor = (op: string, blob: string) => requests.filter(msg => msg.t === op && msg.blob === blob).map(msg => msg.thread);
  const blobFetch = (async (input: URL, init?: RequestInit) => {
    if (init?.method === "PUT") return fetch(new URL(input.pathname, `http://127.0.0.1:${f.relay.port}`), init);
    const bytes = objects.get(input.pathname.slice(1));
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  }) as typeof fetch;
  let live: LiveSession | undefined;
  try {
    const daemon = await f.bosund({ blobFetch });
    const thread = await f.createThread();
    const { keys, list, keyrings } = f.client;
    const keyring = keyrings.get(thread)!;
    const key = keyring.current!;
    const proof = buildThreadMeta({ field: "title", value: "Scoped checkpoint title",
      hlc: { dev: keys.device, wall: Date.now(), n: 0 } }, { list, keyring, author: keys, headEpoch: 0 });
    const writerSocket = f.client.ws!;
    writerSocket.send(JSON.stringify(proof));
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === 1);
    const base = f.relay.store.metadata.head(f.account, thread);
    const checkpointPart = sealMetaCheckpointPart([proof], key.secret);
    const transfer = new BlobTransfer(relayUrl(port), message => {
      writerSocket.send(JSON.stringify({ ...message, thread }));
      return true;
    }, blobFetch);
    writerSocket.addEventListener("message", e => transfer.receive(JSON.parse(String(e.data))));
    try {
      await transfer.uploadCiphertext(checkpointPart.part.blob, checkpointPart.ciphertext);
      writerSocket.send(JSON.stringify(signMetaCheckpoint({
        v: 0, t: "meta_checkpoint", account: f.account, thread, from: EMPTY_META_CURSOR, base,
        author: keys.device, ckpt: list.checkpoint(), key: key.key, parts: [checkpointPart.part],
      }, keys.sign.seed)));
      await until(() => f.client.inbox.some(message => message.t === "meta_checkpoint_stored"));
    } finally { transfer.disconnect(); }
    const secure = new Map([
      ["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)],
    ]);
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, value) { secure.set(key, value); } },
      localStore: store,
    });
    f.client.disconnect();
    const imageBytes = fromB64u("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII");
    const sealedImage = sealBlob(imageBytes);
    let sameHost = true;
    let localReads = 0;
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true, blobFetch,
      async writerLocalAttachment({ account, relay, writer, reference }) {
        expect(account).toBe(f.account);
        expect(relay).toBe(relayUrl(f.relay.port!));
        expect(writer).toBe(f.machine.device);
        expect(reference).toEqual(sealedImage.reference);
        localReads++;
        return sameHost ? openBlob(reference, sealedImage.ciphertext) : null;
      },
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = raw => {
          requests.push(JSON.parse(String(raw)));
          return send(raw);
        };
        return socket;
      },
    });
    const { source } = live;
    live.start();
    await until(() => source.accountThreadDeletion?.() === true && live!["relay"].threadLive(thread));
    await waitFor(async () => (await live!.threadMeta(thread)).fields.title?.value === "Scoped checkpoint title"
      ? true : undefined, "metadata recovered from its scoped checkpoint");
    expect(scopeFor("blob_get", checkpointPart.part.blob)).toEqual([thread]);
    const upload = async (target: string, id: string) => {
      const picked = new Blob([id], { type: "text/plain" });
      const updates: PendingAttachment[] = [];
      const stop = source.subscribe(event => {
        if (event.type === "upload") updates.push(event.attachment);
      });
      try {
        await source.uploadAttachment(target, { id, name: `${id}.txt`, status: "uploading",
          bytes: picked.size, mime: picked.type, kind: "file", picked });
        const encrypted = updates.filter(u => u.status === "encrypted");
        expect(encrypted).toHaveLength(1);
        expect(updates.at(-1)?.status).toBe("encrypted");
        return encrypted[0]!;
      } finally { stop(); }
    };
    const legacy = await upload(f.newThread().thread, "legacy");
    const managed = await upload(thread, "managed");
    for (const op of ["blob_put", "blob_commit"]) {
      expect(scopeFor(op, legacy.committed!.blob)).toEqual([undefined]);
      expect(scopeFor(op, managed.committed!.blob)).toEqual([thread]);
    }
    await source.sendMessage(thread, "Fixture files", [legacy, managed]);
    const message = await waitFor(async () => (await source.timeline(thread, 30))
      .find(row => row.item.kind === "user" && row.item.md === "Fixture files"), "attachment record");
    for (const attachment of [legacy, managed]) {
      const read = await source.readAttachment(thread, message.item.id, attachment.id);
      expect(new TextDecoder().decode(read.bytes)).toBe(attachment.id);
    }
    expect(scopeFor("blob_get", legacy.committed!.blob)).toEqual([thread, undefined]);
    expect(scopeFor("blob_get", managed.committed!.blob)).toEqual([thread]);

    await source.sendMessage(thread, "hold queued attachment fixture");
    await waitFor(async () => (await source.thread(thread)).run ?? undefined, "active run for queue test");
    await source.queue(thread, "Queued files", undefined, [managed]);
    const queued = await waitFor(async () => (await source.thread(thread)).queued.find(row => row.text === "Queued files"), "verified queued record");
    expect(queued.files).toMatchObject([{ attachmentId: managed.id, mime: expect.stringMatching(/^text\/plain(?:;|$)/) }]);
    const queuedFile = await source.readAttachment(thread, queued.id, queued.files![0]!.attachmentId!);
    expect(new TextDecoder().decode(queuedFile.bytes)).toBe(managed.id);
    await expect(source.readAttachment(thread, "queued-0", managed.id)).rejects.toMatchObject({ code: "attachment_not_synced" });
    await expect(source.readAttachment(thread, queued.id, legacy.id)).rejects.toMatchObject({ code: "attachment_not_synced" });
    expect(scopeFor("blob_get", managed.committed!.blob)).toEqual([thread, thread]);

    const writer = daemon.bosund["writer"](thread);
    const imageItem = "itm_fixture_writer_local";
    const imageAttachment = "att_fixture_writer_local";
    writer.write({
      item: imageItem, ts: Date.now(), kind: "tool_call", status: "completed",
      data: { server: "codex", name: "imageGeneration", attachments: [{
        id: imageAttachment, name: "portrait.png", mime: "image/png",
        ...sealedImage.reference, width: 1, height: 1, writerLocal: true,
      }] },
    });
    await waitFor(async () => (await source.timeline(thread, 30)).find(row => row.item.id === imageItem),
      "signed writer-local image record");
    expect((await source.readAttachment(thread, imageItem, imageAttachment)).bytes).toEqual(imageBytes);
    sameHost = false;
    await expect(source.readAttachment(thread, imageItem, imageAttachment)).rejects.toMatchObject({
      code: "attachment_writer_local", message: "仅保存在生成它的设备上",
    });
    expect(localReads).toBe(2);
    expect(scopeFor("blob_get", sealedImage.reference.blob)).toEqual([]);

    const snapshotTime = Date.now();
    const body = { item: "itm_snapshot_fixture", kind: "assistant_message", status: "completed", ts: snapshotTime,
      data: { text: "Scoped snapshot fixture" } };
    const part = await live["blobs"].snapshot(thread).upload(canonicalBytes([body]));
    await daemon.bosund.uplink.flush(1_000);
    const head = f.relay.store.head(thread, f.account)!;
    const snapshot = buildRecord({
      thread, epoch: head.epoch + 1, seq: 1, prev: head.hash, threadKey: daemon.identity.threadKey(thread),
      writer: { deviceId: f.machine.device, signingSeed: f.machine.sign.seed },
      body: { item: "itm_scoped_snapshot", kind: "snapshot", status: "completed", ts: snapshotTime,
        data: { fromEpoch: head.epoch, upToSeq: head.seq, headHash: b64u(head.hash), items: 1,
          state: { parts: [part], items: 1, bytes: part.size }, meta: { inline: [] } } },
    });
    expect(writer.appendScheduledSnapshot(snapshot, snapshotTime)).toBe(true);
    await waitFor(async () => {
      const cursor = await live!["projection"].cursor(thread);
      return cursor.epoch === snapshot.envelope.epoch ? cursor : undefined;
    }, "committed scoped snapshot");
    expect(scopeFor("blob_get", part.blob)).toEqual([thread]);
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
});

test("live metadata compaction verifies its prefix, reserves replacements and resumes quota-blocked edits", async () => {
  const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = portProbe.port!;
  await portProbe.stop(true);
  const objects = new Map<string, Uint8Array>();
  const f = await fixture({ signedRelay: true, port, metaPrune: true, metaLimits: { threadRows: 6 }, blobs: {
    uploadUrl: `https://127.0.0.1:${port}/v0/blobs/`,
    objects: {
      async put(key, bytes) { objects.set(key, bytes.slice()); },
      async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://objects.example/${key}`; },
    },
  } });
  let store = new SqliteProjection(join(f.dir, "compaction-client.sqlite"));
  const { keys: owner } = f.client;
  const secure = new Map([
    ["device-signing-key", b64u(owner.sign.seed)], ["device-encryption-key", b64u(owner.box.secretKey)],
  ]);
  const sent: Record<string, unknown>[] = [];
  const received: Record<string, unknown>[] = [];
  let identityState: string | null = null;
  const acceptFrame = testFrameReplayStore();
  let live: LiveSession | undefined;
  let beforeUpload: (() => Promise<void>) | undefined;
  let refuseUpload = false;
  const blobFetch = (async (input: URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const run = beforeUpload;
      beforeUpload = undefined;
      await run?.();
      if (refuseUpload) return new Response(null, { status: 503 });
      return fetch(new URL(input.pathname, `http://127.0.0.1:${port}`), init);
    }
    const bytes = objects.get(input.pathname.slice(1));
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  }) as typeof fetch;

  async function start(thread: string, metadataCompactionRows?: number) {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: { async get(key) { return secure.get(key) ?? null; }, async set(key, val) { secure.set(key, val); } },
      localStore: {
        async getSetting() { return identityState; },
        async setSetting(_a, _k, value) { identityState = value; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    received.length = 0;
    live = new LiveSession({
      identity, store, blobFetch, url: relayUrl(port), allowInsecureLoopback: true,
      ...(metadataCompactionRows !== undefined && { metadataCompactionRows }),
      openSocket(url) {
        const socket = new WebSocket(url);
        const send = socket.send.bind(socket);
        socket.send = raw => { sent.push(JSON.parse(String(raw))); send(raw); };
        socket.addEventListener("message", event => { received.push(JSON.parse(String(event.data))); });
        return socket;
      },
    });
    live.start();
    await until(() => received.some(message => message.t === "meta_live" && message.thread === thread), 3000, "live metadata");
    return live;
  }

  try {
    await f.bosund();
    const thread = await f.createThread();
    const ring = f.client.keyrings.get(thread)!;
    const hlc = { dev: owner.device, wall: Date.now(), n: 0 };
    const build = (update: MetaUpdate) => buildThreadMeta(update, {
      keyring: ring, list: f.client.list, author: owner, headEpoch: 0,
    });
    const overwritten = build({ field: "title", value: "overwritten", hlc });
    const clear = build({ field: "title", value: null, hlc: { ...hlc, n: 1 } });
    const deferred = build({ field: "title", value: "future", hlc: { ...hlc, wall: hlc.wall + META_FUTURE_MS + 60_000 } });
    const read = build({ field: "readUpTo", value: { epoch: 0, seq: 2 }, hlc });
    const deferredRead = build({ field: "readUpTo", value: { epoch: 0, seq: 3 }, hlc: { ...hlc, wall: hlc.wall + META_FUTURE_MS + 60_000 } });
    const projectedOnly = build({ field: "archived", value: true, hlc });
    const prefix = [overwritten, clear, deferred, read, deferredRead];
    for (const proof of prefix) f.client.ws!.send(JSON.stringify(proof));
    await until(() => f.relay.store.metadata.head(f.account, thread).seq === prefix.length);
    const source = await start(thread);
    await store.applyProjection({ metaEnvelopes: [projectedOnly] });
    const firstHead = f.relay.store.metadata.head(f.account, thread);
    const provenanceKey = `meta.checkpoint.provenance.v0:${thread}`;
    beforeUpload = async () => {
      expect(await store.getSetting(f.account, provenanceKey)).toMatchObject({
        checkpoint: { base: firstHead },
        proofs: [[2, 3, 4, 5].map(seq => ({ source: { at: { seq } } }))],
      });
      await source.writeMeta(thread, { field: "pinned", value: true, hlc });
      await until(() => f.relay.store.metadata.head(f.account, thread).seq === prefix.length + 1);
    };
    expect(await source.compactMetadata(thread)).toEqual(firstHead);
    const first = f.relay.store.metadata.checkpoint(f.account, thread)!;
    expect(first).toMatchObject({ from: EMPTY_META_CURSOR, base: firstHead });
    expect(f.relay.store.metadata.head(f.account, thread).seq).toBe(prefix.length + 1);
    const open = (checkpoint: MetaCheckpoint) => checkpoint.parts.flatMap(part =>
      openMetaCheckpointPart(part, objects.get(`blobs/${f.account}/${part.blob}`)!, ring.current!.secret));
    const firstProofs = open(first);
    expect(firstProofs).toEqual([clear, deferred, read, deferredRead]);
    expect(sent.filter(message => message.t === "blob_put").map(message => message.blob)).toEqual(first.parts.map(part => part.blob));
    expect(JSON.stringify(sent)).not.toContain("fileKey");

    source.stop();
    store.close();
    store = new SqliteProjection(join(f.dir, "compaction-client.sqlite"));
    expect(await store.getSetting(f.account, provenanceKey)).toMatchObject({ checkpoint: first });
    const restarted = await start(thread);
    const tail = f.relay.store.metadata.head(f.account, thread);
    const firstObject = `blobs/${f.account}/${first.parts[0]!.blob}`;
    const original = objects.get(firstObject)!;
    const reserves = () => sent.filter(message => message.t === "meta_checkpoint_reserve").length;
    const beforeCorruption = reserves();
    objects.set(firstObject, new Uint8Array(original.byteLength));
    await expect(restarted.compactMetadata(thread)).rejects.toThrow("complete verified prefix");
    expect(reserves()).toBe(beforeCorruption);
    objects.set(firstObject, original);

    refuseUpload = true;
    await expect(restarted.compactMetadata(thread)).rejects.toThrow("Blob transfer unavailable");
    expect(sent.findLast(message => message.t === "meta_checkpoint_cancel")).toMatchObject({
      checkpoint: { from: first.base, base: tail },
    });
    expect(f.relay.store.metadata.checkpoint(f.account, thread)).toEqual(first);

    refuseUpload = false;
    expect(await restarted.compactMetadata(thread)).toEqual(tail);
    const second = f.relay.store.metadata.checkpoint(f.account, thread)!;
    expect(second).toMatchObject({ from: first.base, base: tail });
    expect(await store.getSetting(f.account, provenanceKey)).toMatchObject({
      checkpoint: second,
      proofs: [[...firstProofs.map(() => ({ source: { checkpoint: first.sig } })), { source: { at: tail } }]],
    });
    expect(open(second).slice(0, -1)).toEqual(firstProofs);
    expect(open(second).at(-1)?.sig).not.toBe(projectedOnly.sig);
    expect(sent.findLast(message => message.t === "meta_checkpoint_reserve")).toMatchObject({ checkpoint: second });
    expect(await restarted.compactMetadata(thread)).toBeUndefined();

    restarted.stop();
    store.close();
    store = new SqliteProjection(join(f.dir, "compaction-fresh-client.sqlite"));
    const fresh = await start(thread, 1);
    expect(received.find(message => message.t === "meta_reset_required")).toMatchObject({ checkpoint: second });
    expect((await fresh.threadMeta(thread)).fields).toMatchObject({ title: { value: null }, pinned: { value: true } });
    expect((await fresh.threadMeta(thread)).fields.archived).toBeUndefined();
    await fresh.writeMeta(thread, { field: "pinned", value: false, hlc: { ...hlc, n: 2 } });
    await until(() => f.relay.store.metadata.checkpoint(f.account, thread)?.base.seq === tail.seq + 1,
      3000, "scheduled compaction for the newly verified tail");
    const scheduled = f.relay.store.metadata.checkpoint(f.account, thread)!;
    expect(scheduled.from).toEqual(second.base);
    await until(() => received.some(message => message.t === "meta_checkpoint_stored" &&
      (message.base as MetaStreamCursor).seq === scheduled.base.seq), 3000, "scheduled checkpoint receipt");

    const historical = buildMeta({
      thread, author: { deviceId: owner.device, signingSeed: owner.sign.seed },
      key: { id: "k91", key: new Uint8Array(32).fill(1) },
      update: { field: "archived", value: true, hlc },
    });
    // Simulate retained historical ciphertext whose committed key grant is missing on this client.
    f.relay.store.addMeta(thread, JSON.stringify(historical), Date.now(), f.account);
    const beforeMissing = reserves();
    await expect(fresh.compactMetadata(thread)).rejects.toThrow("complete verified prefix");
    expect(reserves()).toBe(beforeMissing);
    expect(f.relay.store.metadata.checkpoint(f.account, thread)).toEqual(scheduled);

    fresh.stop();
    const quotaThread = await f.createThread();
    const quotaState = () => store.getSetting(f.account, `meta.resume.v0:${quotaThread}`) as
      Promise<NonNullable<Batch["metaSync"]>[number]["value"]>;
    const metadataPublishes = () => sent.filter(message => message.t === "meta_publish" && message.thread === quotaThread);
    function seedTail(rows: number) {
      for (let n = 0; n < rows; n++) {
        const proof = buildThreadMeta({ field: "archived", value: n % 2 === 0, hlc: { ...hlc, n } }, {
          keyring: f.client.keyrings.get(quotaThread)!, list: f.client.list, author: owner, headEpoch: 0,
        });
        f.relay.store.addMeta(quotaThread, JSON.stringify(proof), Date.now(), f.account);
      }
      return f.relay.store.metadata.head(f.account, quotaThread);
    }
    const limit = seedTail(6);
    const editor = await start(quotaThread);
    refuseUpload = true;
    await editor.writeMeta(quotaThread, { field: "pinned", value: true, hlc });
    await until(() => sent.some(message => message.t === "meta_checkpoint_cancel" &&
      (message.checkpoint as MetaCheckpoint).thread === quotaThread), 3000, "failed quota compaction cancelled");
    refuseUpload = false;
    await waitFor(async () => (await quotaState()).cursor.seq === limit.seq + 1 ? true : undefined,
      "same-sequence quota retry published", 5000);
    const [blocked, delivered] = metadataPublishes();
    expect(metadataPublishes()).toHaveLength(2);
    expect(blocked?.since).toEqual(limit);
    expect(delivered).toMatchObject({ since: limit, envelope: blocked?.envelope });
    expect(delivered?.id).not.toBe(blocked?.id);
    expect((await editor.threadMeta(quotaThread)).fields.pinned?.value).toBe(true);

    // The independent producer verifies rows that this publisher missed. Its old since must survive reconnect.
    const behind = (await quotaState()).cursor;
    const nextBase = seedTail(5);
    const notices: DataEvent[] = [];
    const unsubscribe = editor.source.subscribe(event => { if (event.type === "metadata-outcome-unknown") notices.push(event); });
    const draft = { text: "Explicitly recover this draft", refs: [], attachments: [] };
    const settings = editor.source.chatSettings!;
    await settings.writeAccount({ ...await settings.readAccount(), syncDrafts: true });
    await editor.source.publishDraft!(quotaThread, draft);
    await until(() => notices.length === 1, 5000, "uncertain metadata notice after quota retry");
    unsubscribe();
    const [firstDraft, repeatedDraft] = metadataPublishes().slice(2);
    expect(firstDraft?.since).toEqual(behind);
    expect(repeatedDraft).toMatchObject({ since: behind, envelope: firstDraft?.envelope });
    expect(repeatedDraft?.id).not.toBe(firstDraft?.id);
    const originalDraft = firstDraft?.envelope;
    if (typeof originalDraft !== "string") throw new Error("Missing original draft publication");
    const uncertainDigest = metaEnvelopeDigest(new TextEncoder().encode(originalDraft));
    expect(notices).toEqual([{ type: "metadata-outcome-unknown", threadId: quotaThread, digest: uncertainDigest }]);
    expect((await quotaState()).cursor).toEqual(nextBase);
    await settings.writeAccount({ ...await settings.readAccount(), syncDrafts: false });
    editor.stop();

    const returning = await start(quotaThread);
    const recovery = returning.source.metadataEdits!;
    expect(await recovery.uncertain(quotaThread)).toEqual([uncertainDigest]);
    await expect(recovery.reapply(quotaThread, uncertainDigest)).rejects.toMatchObject({ code: "unsupported_op" });
    expect(metadataPublishes()).toHaveLength(4);
    await settings.writeAccount({ ...await settings.readAccount(), syncDrafts: true });
    await Promise.all([recovery.reapply(quotaThread, uncertainDigest), recovery.reapply(quotaThread, uncertainDigest)]);
    await waitFor(async () => (await quotaState()).cursor.seq === nextBase.seq + 1 ? true : undefined,
      "explicit metadata edit published");
    expect(metadataPublishes()).toHaveLength(5);
    const freshDraft = metadataPublishes().at(-1);
    expect(freshDraft?.since).toEqual(nextBase);
    expect(freshDraft?.envelope).not.toBe(originalDraft);
    expect((await returning.threadMeta(quotaThread)).newestDraft?.value).toEqual(draft);
    expect(await recovery.uncertain(quotaThread)).toEqual([]);
    expect((await quotaState()).pending).toContainEqual({
      digest: uncertainDigest, text: originalDraft, since: behind, uncertain: true, reapplied: true,
    });
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 25_000);

test("live machine inventory crosses the relay encrypted and survives key rotation and daemon/client restarts", async () => {
  const f = await fixture({ signedRelay: true, pageSize: 1 });
  const scratchWorkspace = new ScratchWorkspace(f.dir);
  const scratchThreads = scratchWorkspace.available() ? true : undefined;
  const scratchDirectoryManagement = scratchWorkspace.managementAvailable() ? true : undefined;
  const store = new SqliteProjection();
  const now = 1_800_000_000_000;
  const privateMarker = "fixture-private-54";
  const accountRef = { id: privateMarker + "-account", runtime: "codex", plan: privateMarker + "@example.test", method: privateMarker } as const;
  const codex: RuntimeInventory = {
    id: "codex", name: "Codex", installed: true, version: "0.169.0-alpha.11.1", path: "/home/" + privateMarker, login: "logged_in",
    accounts: [accountRef], health: {
      ok: false, checkedAt: now, failure: { class: "unknown", retryable: true, message: privateMarker },
    },
  };
  const limit: RateLimitState = {
    runtime: "codex", account: accountRef.id, native: "codex:primary", window: "five_hour", utilization: 0.25,
    status: "allowed", limited: false, source: "probe", resetAt: now + 1000, windowMinutes: 300, at: now,
  };
  let runtimes: RuntimeInventory[] = [
    codex,
    { ...codex, id: "claude", version: "2.1.10", login: "logged_out", accounts: [] },
    { ...codex, id: "dsh", version: privateMarker + "@example.test", login: "unknown", accounts: [] },
  ];
  const inventory: DiscoveryInventory = {
    async refreshRuntimes() { return runtimes; },
    inventory: () => runtimes,
    rateLimits: () => [
      limit,
      { ...limit, account: "another-account", window: "weekly", utilization: 1 },
      { ...limit, runtime: "claude", window: "weekly", utilization: 1 },
      { ...limit, native: "primary", window: "primary", resetAt: now, utilization: 1 },
      { ...limit, native: "primary", window: "primary", resetAt: null, utilization: 0.4 },
      { ...limit, window: "weekly", resetAt: null, utilization: 1, at: now - 15 * 60_000 },
      { ...limit, window: "secondary", utilization: null, limited: false },
    ],
    quotaSink: () => () => {},
    accountFor: runtime => runtime === "codex" ? accountRef.id : "unknown",
  };
  const reader = f.client.keys;
  const settings = new Map<string, string>();
  const acceptFrame = testFrameReplayStore();
  const secrets = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  const events: DataEvent[] = [];
  const wire: string[] = [];
  const ring = new Keyring(f.account);
  let live: LiveSession | undefined;
  let unsubscribe: (() => void) | undefined;

  async function startClient() {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        async getSetting(_account, key) { return settings.get(key) ?? null; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, key, value) { if (value === null) settings.delete(key); else settings.set(key, value); },
      },
      secureStore: {
        async get(key) { return secrets.get(key) ?? null; },
        async set(key, value) { secrets.set(key, value); },
      },
    });
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", event => wire.push(String(event.data)));
        return socket;
      },
    });
    unsubscribe = live.source.subscribe(event => events.push(event));
    live.start();
    return identity;
  }

  async function sendGrant(grant: GrantEnvelope) {
    f.client.ws!.send(JSON.stringify(grant));
    await until(() => f.client.inbox.some(m => m.t === "granted" && m.scope === grant.scope && m.to === grant.to && m.key === grant.key),
      3000, "grant stored");
  }

  async function activate(key: string) {
    const list = f.client.list;
    const entry = keyActiveEntry(list, deviceSigner(reader), key, now);
    list.append(entry);
    await f.client.publish(entry);
  }

  const machineRow = () => {
    const update = events.findLast(e => e.type === "machines");
    return update?.machines.find(machine => machine.id === f.machine.device);
  };

  const envelopes = (): DiscoveryEnvelope[] =>
    wire.map(line => JSON.parse(line)).filter(m => m.t === "disc" && m.author === f.machine.device);
  const waitForReport = (key: string, matches: (inventory: Inventory, seq: number) => boolean, description: string) =>
    waitFor(() => {
      for (const envelope of envelopes().reverse()) {
        if (envelope.key !== key) continue;
        const report = openDiscovery(envelope, { list: f.client.list, accountKeys: ring });
        if (matches(report.inventory, envelope.seq)) return report;
      }
    }, description);
  const sshHost = "fixture-mini.test";
  const homeDirectory = "/Users/fixture-mini";
  const daemonOptions = { now: () => now, discovery: { name: "Hermetic Mini", inventory, sshHost, homeDirectory } };

  try {
    await startClient();
    await until(() => machineRow()?.runtimes === null, 3000, "verified machine without inventory");
    expect(events.findLast(e => e.type === "machines")?.machines).toHaveLength(2);
    expect(envelopes()).toHaveLength(0);

    const material = committedAccountKey(f.account, f.accountMaterial);
    const recipient = (device: typeof f.machine) => ({ id: device.device, box: device.box.publicKey });
    for (const to of [
      ...[reader, f.machine, f.peer].map(recipient),
      { id: f.account, box: f.client.list.accountKeys.rbox },
    ]) await sendGrant(buildGrant(material, to, reader, f.client.list));
    await activate(material.key);
    let daemon = await f.bosund(daemonOptions);
    ring.add(material);
    const { envelope: first, inventory: opened } = await waitForReport(material.key,
      report => Array.isArray(report.runtimes), "encrypted runtime inventory under the activated key");
    expect(() => openDiscovery(first, { list: f.client.list, accountKeys: new Keyring(f.account) })).toThrow("no account key k1");
    expect(opened).toEqual({
      name: "Hermetic Mini", at: now, taskRefCopies: true, taskOrchestrationV1: true, clientTaskSend: true, sshHost, homeDirectory,
      prCheckoutRefusalDetails: true, sendNotAfter: true, taskUserRetry: true, pauseActions: true, threadFork: true,
      // Profile subtasks and each rule's profile permission, outside the closed settings projection.
      taskProfileChildren: true, taskProfilePolicy: { revision: 0, default: [], peers: [] },
      ...(scratchThreads && { scratchThreads }),
      ...(scratchDirectoryManagement && { scratchDirectoryManagement }),
      directLan: { v: 1, enabled: false, endpoints: [] },
      // Runtime switches and usage sources: the writer's own copy, and the copy in the signed machine settings.
      runtimePreferences: { disabled: [], revision: 0 }, usageSources: [], usageSourceActions: true,
      machineSettings: {
        daemonVersion: VERSION, labelRevision: 0, registeredProjects: 0,
        runtimePreferences: { disabled: [], revision: 0 }, usageSources: [], usageSourceActions: true,
        taskPolicy: {
          revision: 0, default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
          cap: null, localCap: null, peers: [],
        },
      },
      mcpServers: [{
        id: "bosun_recall", name: "Bosun Recall", scope: "user", status: "connected", rules: [],
        tools: ["bosun_thread_read", "bosun_search", "bosun_thread_list"].map(name => ({
          id: name, name, risk: "read", setting: "always_allow",
        })),
      }],
      worktreeWorkspace: true, workspaceAttach: true, worktreeBaseExact: true, workspaceCleanup: { after: "2h", bytes: 0 }, policy: [
      { source: "default", decision: "ask" }, { source: f.machine.device, decision: "accept" },
    ], runtimes: [
      { id: "codex", version: "0.169.0-alpha.11.1", login: "logged_in", accountCount: 1, healthy: false, limits: [
        { window: "five_hour", remaining: 0.75, limited: false, resetAt: now + 1000, observedAt: now },
        { window: "primary", remaining: 0.6, limited: false, resetAt: null, observedAt: now },
      ] },
      { id: "claude", version: "2.1.10", login: "logged_out", accountCount: 0, healthy: false, limits: [] },
      { id: "dsh", login: "unknown", accountCount: null, healthy: false, limits: [],
        privacy: { sessionLogUpload: false, telemetry: false }, profiles: ["dsh_native_default"] },
    ] });
    expect(JSON.stringify(opened)).not.toContain(privateMarker);
    expect(wire.join("\n")).not.toContain(privateMarker);
    expect(wire.join("\n")).not.toContain("Hermetic Mini");
    expect(wire.join("\n")).not.toContain(sshHost);
    expect(wire.join("\n")).not.toContain(homeDirectory);
    expect(wire.join("\n")).not.toContain("taskRefCopies");
    expect(wire.join("\n")).not.toContain("taskOrchestrationV1");
    expect(wire.join("\n")).not.toContain("taskProfilePolicy");
    expect(wire.join("\n")).not.toContain("clientTaskSend");
    expect(wire.join("\n")).not.toContain("prCheckoutRefusalDetails");
    expect(wire.join("\n")).not.toContain("sendNotAfter");
    expect(wire.join("\n")).not.toContain("directLan");
    expect(wire.join("\n")).not.toContain("machineSettings");
    expect(wire.join("\n")).not.toContain("workspaceCleanup");
    expect(wire.join("\n")).not.toContain("worktreeWorkspace");
    expect(wire.join("\n")).not.toContain("scratchThreads");
    expect(wire.join("\n")).not.toContain("scratchDirectoryManagement");
    expect(wire.join("\n")).not.toContain("bosun_recall");

    const beforePolicy = envelopes().at(-1)!.seq;
    expect(await f.client.call({
      op: "policy_set", source: f.peer.device, decision: "reject", maxMode: "read_only",
      projects: [f.project.id], runtimes: ["codex"], ifRevision: 0,
    })).toMatchObject({ outcome: "accepted", revision: 1 });
    const { inventory: { policy: updatedPolicy } } = await waitForReport(material.key,
      (report, seq) => seq > beforePolicy && report.machineSettings?.taskPolicy?.revision === 1,
      "encrypted policy summary with committed revision");
    expect(updatedPolicy).toEqual([
      { source: "default", decision: "ask" }, { source: f.machine.device, decision: "accept" },
      { source: f.peer.device, decision: "reject" },
    ]);
    expect(wire.join("\n")).not.toContain(f.project.id);

    // A second machine already has a stored discovery record, forcing catch-up to page.
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    try {
      await peer.connect();
      peer.ws!.send(JSON.stringify(buildDiscovery({ account: f.account, author: f.peer, seq: 1, accountKey: material,
        inventory: { name: "Hermetic Peer", at: now, runtimes: [], sshHost: "peer.test\n", homeDirectory: "relative" } })));
      await until(() => peer.inbox.some(message => message.t === "disc_stored"), 3000, "signed peer report");
    } finally {
      peer.disconnect();
    }

    const { projected, other, installed } = await waitFor(async () => {
      const machines = await live!.source.machines();
      const projected = machines.find(machine => machine.id === f.machine.device);
      const other = machines.find(machine => machine.id === f.peer.device);
      if (projected?.online && projected.runtimes && other?.name === "Hermetic Peer") {
        return { projected, other, installed: projected.runtimes };
      }
    }, "both discovery pages");
    expect(projected).toMatchObject({ clientTaskSend: true, worktreeWorkspace: true, workspaceCleanup: { after: "2h", bytes: 0 } });
    expect(projected.prCheckoutRefusalDetails).toBe(true);
    expect(other.prCheckoutRefusalDetails).toBeUndefined();
    expect(projected).toMatchObject({ name: "Hermetic Mini", online: true, presenceUnknown: false, sshHost, homeDirectory });
    expect(other.sshHost).toBeUndefined();
    expect(other.homeDirectory).toBeUndefined();
    const thread = await live!.source.createThread({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });
    const selected = await waitFor(async () => (await live!.source.threads()).find(item =>
      item.id === thread && item.location.path), "verified thread location");
    const target = editorTarget(selected.location, projected, other.id, "/Users/viewer", { path: "app file.ts", line: 7 });
    expect(target).toMatchObject({ machineId: f.machine.device, local: false, root: f.project.path });
    expect(remoteEditorUrl("vscode", target!)).toBe(
      `vscode://vscode-remote/ssh-remote+${sshHost}${f.project.path.split("/").map(encodeURIComponent).join("/")}/app%20file.ts:7:1`,
    );
    expect(editorTarget(selected.location, other, other.id, "/Users/viewer")).toBeUndefined();
    expect(editorTarget(selected.location, projected, f.machine.device, homeDirectory)).toMatchObject({ local: true, root: f.project.path });
    expect(editorTarget(selected.location, projected, other.id, "/Users/viewer", { path: "../escape" })).toBeUndefined();
    expect(installed.map(runtimeDetails)).toEqual([
      "2.1.10 · 未登录 · 0 个账号", "0.169.0-alpha.11.1 · 已登录 · 1 个账号", "版本未知 · 登录状态未知 · 账号数未知",
    ]);
    expect(runtimeHealth(installed[1]!)).toBe("健康检查未通过");
    expect(runtimePrivacy(installed[1]!)).toEqual([]);
    expect(runtimePrivacy(installed[2]!)).toEqual(["会话日志上传 · 已关闭", "遥测 · 已关闭"]);
    expect(runtimeQuota(installed[1]!, now)).toEqual(["5 小时额度 · 剩余 75%", "主要额度 · 剩余 60%"]);
    expect(runtimeQuota(installed[1]!, now + 1000)).toEqual(["主要额度 · 剩余 60%"]);
    expect(runtimeQuota(installed[1]!, now + 15 * 60_000)).toEqual(["暂未获取到额度数据"]);
    expect(runtimeQuota(installed[2]!, now)).toEqual(["暂未获取到额度数据"]);

    // Pairing can open a second, signed machine socket during startup. Its name-only
    // bootstrap must not permanently replace the daemon's full summary in the relay slot.
    const bootstrap = new TestClient(f.machine, () => f.relay.port!, f.machine, f.client.list, true);
    try {
      await bootstrap.connect();
      const deadline = performance.now() + 3000;
      while (true) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error("Timed out publishing late bootstrap");
        const seq = nextDiscoverySeq(daemon.store.log.db);
        bootstrap.ws!.send(JSON.stringify(buildDiscovery({ account: f.account, author: f.machine, seq,
          accountKey: material, inventory: { name: "Bootstrap", at: now } })));
        const reply = await waitFor(() => bootstrap.inbox.find(message =>
          (message.t === "disc_stored" || message.t === "rejected") &&
          message.account === f.account && message.author === f.machine.device && message.seq === seq),
        "late bootstrap reply", remaining);
        if (reply.t === "disc_stored") {
          await until(() => (machineRow()?.inventorySeq ?? 0) > seq && machineRow()?.runtimes?.length === 3,
            3000, "full report restored after late bootstrap");
          break;
        }
        // The daemon can publish a newer sequence first on its own socket.
        expect(reply.code).toBe("stale");
      }
    } finally {
      bootstrap.disconnect();
    }
    const beforeRotation = Math.max(...envelopes().map(message => message.seq));

    await daemon.bosund.stop();
    daemon.store.close();
    const rotated = accountKey({ list: f.client.list, author: reader, at: now });
    f.client.list.append(JSON.parse(JSON.stringify(rotated.entry)));
    await f.client.publish(rotated.entry);
    for (const grant of rotated.grants) await sendGrant(grant);
    await activate(rotated.material.key);
    await until(() => machineRow()?.runtimes === null, 3000, "old key report invalidated");
    expect(machineRow()?.sshHost).toBeUndefined();
    runtimes = [{ ...codex, version: "0.135.0" }];
    daemon = await f.bosund(daemonOptions);
    await until(() => f.logs.filter(line => line.startsWith("mailbox drained")).length >= 2, 3000, "restarted daemon");
    ring.add(rotated.material);
    const { envelope: rotatedDisc, inventory: rotatedInventory } = await waitForReport(rotated.material.key,
      report => Array.isArray(report.runtimes), "encrypted runtime inventory under the rotated key");
    await until(() => machineRow()?.runtimes?.some(runtime => runtime.version === "0.135.0") === true, 3000, "updated runtime version");
    expect(rotatedDisc.seq).toBeGreaterThan(beforeRotation);
    expect(rotatedInventory.runtimes?.map(({ id, version }) => ({ id, version }))).toEqual([{ id: "codex", version: "0.135.0" }]);
    expect(rotatedInventory.scratchThreads).toBe(scratchThreads);
    expect(rotatedInventory.scratchDirectoryManagement).toBe(scratchDirectoryManagement);
    expect(wire.join("\n")).not.toContain("scratchDirectoryManagement");

    // A full client restart may display the same verified head, but cannot roll it back,
    // including a valid old-key signature with a higher sequence.
    unsubscribe?.();
    live!.stop();
    events.length = 0;
    const identity = await startClient();
    await until(() => machineRow()?.runtimes?.some(runtime => runtime.version === "0.135.0") === true, 3000, "runtime after client restart");
    expect(machineRow()?.clientTaskSend).toBe(true);
    const stale = buildDiscovery({ account: f.account, author: f.machine, seq: first.seq, accountKey: rotated.material,
      inventory: { name: "Old report", at: now, runtimes: [] } });
    await expect(identity.openMachineDiscovery(stale)).rejects.toMatchObject({ code: "rollback" });
    const oldKey = buildDiscovery({ account: f.account, author: f.machine, seq: rotatedDisc.seq + 100, accountKey: material,
      inventory: { name: "Old key", at: now, runtimes: [] } });
    await expect(identity.openMachineDiscovery(oldKey)).rejects.toMatchObject({ code: "unknown_key" });
    const forged = { ...rotatedDisc, seq: rotatedDisc.seq + 100 };
    await expect(identity.openMachineDiscovery(forged)).rejects.toMatchObject({ code: "bad_signature" });
    const clientDiscovery = buildDiscovery({ account: f.account, author: reader, seq: 1, accountKey: rotated.material,
      inventory: { name: "Client", at: now } });
    await expect(identity.openMachineDiscovery(clientDiscovery)).rejects.toMatchObject({ code: "not_machine" });
  } finally {
    unsubscribe?.();
    live?.stop();
    store.close();
    await f.cleanup();
  }
}, 15_000);

test.each(["finish", "stop", "stop-stale", "stop-cross-parent"])("signed clients can answer native Codex workers and replay their state after %s", async (ending) => {
  const f = await fixture({ signedRelay: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  const keys = f.client.keys;
  const secrets = new Map([
    ["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)],
  ]);
  const events: DataEvent[] = [];
  const wire: string[] = [];
  const stores: SqliteProjection[] = [];
  let live: LiveSession | undefined;

  async function connect() {
    const settings = new Map<string, string | null>();
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting(_account, key) { return settings.get(key) ?? null; },
        async setSetting(_account, key, value) { settings.set(key, value); },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
    });
    const store = new SqliteProjection();
    stores.push(store);
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", ({ data }) => wire.push(String(data)));
        return socket;
      },
    });
    live.source.subscribe(event => events.push(event));
    live.start();
    return live.source;
  }

  try {
    const daemon = await f.bosund({ openAdapter: (_info, config) => openCodexAdapter({
      ...config, approvalPolicy: "untrusted", env: { HOME: f.dir, CODEX_HOME: join(f.dir, "codex-fixture") },
      argv: [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"), "child-transcripts", ending === "finish" ? "approve" : ending],
    }) });
    const parent = await f.createThread("codex");
    f.client.disconnect();
    let source = await connect();
    await waitFor(async () => (await source.threads()).find(thread => thread.id === parent), "parent thread grant");
    await source.sendMessage(parent, "spawn disposable workers");

    const resolve = async (child: string) => codexChildThread((await source.thread(parent)).summary,
      "codex:child:" + child, await source.threads());
    const messages = async (thread: string) => (await source.timeline(thread, 20)).flatMap(({ item }) =>
      item.kind === "assistant" ? [item.md] : []);
    const a = await waitFor(() => resolve("worker-a"), "verified v1 child");
    const b = await waitFor(() => resolve("worker-b"), "verified v2 child");
    expect(a).not.toBe(b);
    await waitFor(async () => (await messages(a)).includes("child-a-live") || undefined, "early child event replayed while live");
    await waitFor(async () => (await messages(b)).includes("child-b-live") || undefined, "sibling live");
    expect((await source.thread(parent)).run).not.toBeNull();
    expect((await source.thread(a)).summary).toMatchObject({ parentThreadId: parent, relationshipHeader: { codexChild: "worker-a" } });
    expect(await resolve("wrong-parent")).toBeUndefined();
    expect(await resolve("wrong-id")).toBeUndefined();
    expect(daemon.store.threads().map(({ thread }) => thread).sort()).toEqual([parent, a, b].sort());

    const approvals = () => daemon.store.items(parent, "approval_request");
    const pending = await waitFor(async () => (await source.timeline(parent, 30)).map(({ item }) => item)
      .find(item => item.kind === "approval" && item.subagent === "codex:child:worker-a"), "early native worker approval");
    expect(pending).toMatchObject({ kind: "approval", state: "pending" });
    expect(daemon.store.item(parent, pending.id)).toMatchObject({
      native: { provider: "codex", thread: "worker-a", turn: "child-turn", item: "command", requestId: "worker-a-approval" },
      data: { subagent: "codex:child:worker-a", scope: ["once"] },
    });
    await waitFor(() => approvals().find(record => record.data.subagent === "codex:child:worker-b"), "sibling approval");
    expect(approvals()).toHaveLength(2);
    await expect(source.approve(a, pending.id, "approve_once")).rejects.toBeDefined();
    if (ending !== "finish") {
      await source.approve(parent, pending.id, "decline");
      const command = await waitFor(() => {
        const body = daemon.store.item(a, "codex:command");
        return body?.status === "declined" ? body : undefined;
      }, "exact worker declined");
      expect(command.data).toMatchObject({ exitCode: null, output: null });
      expect(daemon.store.item(parent, pending.id)).toMatchObject({
        status: "declined", data: { resolution: { decision: "decline", by: keys.device } },
      });
    } else {
      await source.approve(parent, pending.id, "approve_once");
      await waitFor(async () => (await messages(a)).includes("worker-action-accepted") || undefined, "exact worker received the decision");
      expect(daemon.store.item(parent, pending.id)).toMatchObject({
        status: "completed", data: { resolution: { decision: "approve_once", by: keys.device } },
      });
    }
    expect(approvals().find(record => record.data.subagent === "codex:child:worker-b")?.status).toBe("waiting");

    // An enrolled device without this thread's grant cannot open the relayed ciphertext.
    await peer.connect();
    peer.sub(a);
    await until(() => peer.alerts.includes("missing_key"), 3000, "ungranted device cannot decrypt");
    expect(peer.keyrings.has(a)).toBe(false);
    expect(peer.items(a)).toEqual([]);
    await expect(source.sendMessage(a, "must stay read-only")).rejects.toMatchObject({ code: "read_only_thread" });

    if (ending !== "finish") {
      const cardA = "codex:child:worker-a";
      const cardB = "codex:child:worker-b";
      const state = async (itemId: string) => (await source.timeline(parent, 30)).map(row => row.item)
        .find(item => item.kind === "subagent" && item.id === itemId);
      await waitFor(() => daemon.store.item(parent, cardA)?.data.lastActivity === "interacted" || undefined, "worker remained active after decline");
      expect(await state(cardA)).toMatchObject({ state: "running" });
      if (ending === "stop-cross-parent") {
        await source.steer(parent, "finish parent");
        await waitFor(async () => (await source.thread(parent)).run === null || undefined, "first parent turn completed");
        await source.sendMessage(parent, "continue observing workers");
        await waitFor(async () => (await messages(a)).includes("child-a-cross-parent") || undefined,
          "verified next worker turn");
        await waitFor(async () => (await source.thread(parent)).run !== null || undefined, "second parent turn visible");
        expect(daemon.store.item(parent, cardA)).toMatchObject({
          status: "running", native: { item: "resume-a", turn: "turn-fixture-2" },
        });
        const c = await waitFor(() => resolve("worker-c"), "worker with delayed ownership verification");
        await waitFor(async () => (await messages(c)).includes("child-c-cross-parent") || undefined,
          "worker start buffered behind the previous completion");
        expect(await messages(c)).toEqual(["child-c-cross-parent", "child-c-first"]);
        const cApproval = await waitFor(() => approvals().find(record =>
          record.status === "waiting" && record.native?.requestId === "worker-c-approval-next"), "buffered worker approval");
        expect(cApproval).toMatchObject({
          native: { thread: "worker-c", turn: "child-turn-next" },
          data: { subagent: "codex:child:worker-c" },
        });
        await source.approve(parent, cApproval.item, "decline");
        expect(daemon.store.item(parent, cApproval.item)).toMatchObject({
          status: "declined", data: { resolution: { decision: "decline", by: keys.device } },
        });
      }
      await source.interrupt(parent);
      const stopped = await waitFor(() => daemon.store.items(parent, "run", "interrupted")[0], "parent Stop settled");
      expect(daemon.store.item(parent, cardA)).toMatchObject({
        data: { agentsStates: { "worker-a": { status: "notFound" } }, childThread: a, lastActivity: null },
      });
      expect(daemon.store.item(parent, cardB)).toMatchObject({ status: "failed", data: { childThread: b } });
      expect(daemon.store.runItems(parent, stopped.item, "run_progress").map(body => body.status).sort())
        .toEqual(ending === "stop-cross-parent" ? ["interrupted"]
          : ["failed", "interrupted", "interrupted", "interrupted", "interrupted"]);
      expect(approvals().find(record => record.data.subagent === cardB)?.status).toBe("cancelled");

      async function checkProjection() {
        const summary = await waitFor(async () => {
          const unknown = await state(cardA);
          const terminal = await state(cardB);
          const { run, summary } = await source.thread(parent);
          if (run === null && unknown?.kind === "subagent" && unknown.state === "unknown" &&
              terminal?.kind === "subagent" && terminal.state === "failed") return summary;
        }, "stopped parent and worker cards reflect confirmed state");
        expect(summary.childRelationships?.find(row => row.item === cardA)).toMatchObject({ state: "状态未知", childThread: a });
        expect(summary.childRelationships?.find(row => row.item === cardB)).toMatchObject({ state: "failed", childThread: b });
        expect(await resolve("worker-a")).toBe(a);
        await waitFor(async () => (await messages(a)).includes("child-a-live") || undefined, "worker transcript retained");
        expect(await messages(a)).toEqual(ending === "stop-cross-parent"
          ? ["child-a-cross-parent", "child-a-live"] : ["child-a-live"]);
      }

      await checkProjection();
      live?.stop();
      await daemon.bosund.stop();
      daemon.store.close();
      const restarted = await f.bosund();
      expect(restarted.store.item(parent, cardA)?.data.agentsStates).toEqual({ "worker-a": { status: "notFound" } });
      expect(restarted.store.item(parent, cardB)?.status).toBe("failed");
      source = await connect();
      await waitFor(() => resolve("worker-a"), "replayed worker link");
      await checkProjection();
      return;
    }

    await source.steer(parent, "stream");
    await until(() => events.some(event => event.type === "delta" && event.threadId === a && event.text === "child-a-stream"),
      3000, "verified child stream");
    await until(() => daemon.store.item(a, "codex:final")?.data.text === "child-a-stream", 3000, "live checkpoint");
    await source.steer(parent, "resume worker");
    await waitFor(async () => (await messages(a)).includes("child-a-restarted") || undefined, "verified new native worker turn");
    expect(daemon.store.item(parent, "codex:child:worker-a")?.status).toBe("running");
    await source.steer(parent, "finish");
    await waitFor(async () => (await messages(parent)).includes("parent-done") || undefined, "parent finished");
    await waitFor(async () => (await messages(a)).includes("child-a-done") || undefined, "child finished");
    await waitFor(async () => (await messages(b)).includes("child-b-done") || undefined, "sibling finished");
    expect(await messages(parent)).toEqual(["parent-done", "parent-live"]);
    expect(await messages(a)).toEqual(["child-a-done", "child-a-restarted", "child-a-first", "worker-action-accepted", "child-a-live"]);
    expect(await messages(b)).toEqual(["child-b-done", "child-b-live"]);
    expect(daemon.store.item(parent, "codex:child:worker-a")?.status).toBe("completed");
    expect(daemon.store.item(parent, "codex:child:worker-b")?.status).toBe("completed");
    expect(approvals().find(record => record.data.subagent === "codex:child:worker-b")?.status).toBe("cancelled");
    expect(wire.join("\n")).not.toMatch(/child-[ab]-(?:live|done|stream)|parent-(?:live|done)|(?:foreign|stale-turn)-private|worker-fixture\.txt|worker-action-accepted/);

    live?.stop();
    source = await connect(); // Fresh projection replays the sealed child log from the relay.
    await waitFor(() => resolve("worker-a"), "reopened verified child");
    await waitFor(async () => (await messages(a)).includes("child-a-done") || undefined, "replayed child completion");
    expect(await resolve("worker-a")).toBe(a);
    expect(await messages(a)).toEqual(["child-a-done", "child-a-restarted", "child-a-first", "worker-action-accepted", "child-a-live"]);
  } finally {
    live?.stop();
    peer.disconnect();
    for (const store of stores) store.close();
    await f.cleanup();
  }
}, 15_000);

test("live task cards decide, inspect and answer the exact delegated child over the signed relay", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const peerHome = join(f.dir, "task-card-peer");
  const peerStore = fixtureStore(peerHome);
  const patchSignal = join(f.dir, "replace-task-card-patch");
  const runtimes: RuntimeInventory[] = [{
    id: "codex", name: "Codex", installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: Date.now(), failure: null },
  }];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown",
  };
  const target = new Bosund({
    home: peerHome, store: peerStore, identity: new MachineIdentity(f.peer, f.account, peerStore.log.db),
    relay: { url: relayUrl(f.relay.port!) },
    projects: { resolve: id => id === f.project.id ? f.project : undefined, list: () => [f.project] },
    log: line => f.logs.push(line), heartbeatMs: 0,
    discovery: { name: "Task card target", inventory },
    openAdapter: async (_info, config) => openCodexAdapter({
      ...config, approvalPolicy: "untrusted",
      argv: [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"),
        "task-card-workflow", patchSignal],
    }),
  });
  let live: LiveSession | undefined;
  let mcp: NonNullable<AdapterConfig["taskMcp"]> | undefined;
  try {
    const keys = f.client.keys;
    const material = committedAccountKey(f.account, f.accountMaterial);
    const list = f.client.list;
    const recipients = [keys, f.machine, f.peer].map(device => ({ id: device.device, box: device.box.publicKey }));
    for (const recipient of [...recipients, { id: f.account, box: list.accountKeys.rbox }]) {
      const grant = buildGrant(material, recipient, keys, list);
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(row => row.t === "granted" && row.to === recipient.id && row.key === material.key),
        3000, "stored account grant");
    }
    const activation = keyActiveEntry(list, deviceSigner(keys), material.key, Date.now());
    list.append(activation);
    await f.client.publish(activation);
    await target.start();
    const parent = await f.bosund({
      discovery: { name: "Task card source", inventory },
      openAdapter: async (_info, config) => {
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), {
          route: { provider: "claude", model: null, mode: "full_access" as const },
        });
      },
    });
    const thread = await f.createThread("claude", { mode: "auto" });
    await until(() => !!parent.store.log.db.query("SELECT 1 FROM bosun_task_discovery WHERE author = ?").get(f.peer.device),
      3000, "verified target discovery");
    f.client.disconnect();
    const secrets = new Map([
      ["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)],
    ]);
    let saved: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return saved; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { saved = value; },
      },
    });
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    const source = live.source;
    live.start();
    await waitFor(async () => (await source.threads()).find(summary => summary.id === thread), "verified parent thread");
    await source.sendMessage(thread, "hold parent");
    const broker = await waitFor(() => mcp, "session task broker");
    const taskText = "Review the synthetic patch";
    const spawn = await broker.call("spawn_task", {
      target: f.peer.device, project: f.project.id, runtime: "codex", text: taskText,
    }, 1, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawn.content[0]!.text);
    const inbox = source.incomingTasks!;
    const focus = { parentThread: thread, itemId: task, source: f.machine.device, target: f.peer.device, task, attempt };
    const pending = await waitFor(() => inbox.focusReady?.(focus)
      ? inbox.snapshot().find(entry => entry.request.attempt === attempt && entry.availability === "ready") : undefined, "target-owned inbox request");
    expect(pending).toMatchObject({ state: "pending", request: { source: f.machine.device, target: f.peer.device, task, attempt,
      policyRevision: 0, textPreview: taskText } });
    expect(peerStore.thread(target.subtasks.journal.target(attempt)!.childThread!)).toBeNull();
    expect(await source.subtaskContext(thread, task)).toEqual({ text: taskText, attachments: [], refs: [] });
    expect(await inbox.decide({ request: { ...pending.request, spawnDigest: "A".repeat(43) }, focus,
      decision: "accept", remember: true })).toBe("not_sent");
    expect(await inbox.decide({ request: pending.request, focus, decision: "accept", remember: false })).toBe("confirmed");
    const resolved = await waitFor(() => inbox.snapshot().find(entry => entry.request.attempt === attempt &&
      entry.state === "resolved"), "resolved inbox item");
    expect(resolved).toMatchObject({ decision: "accept", decidedBy: keys.device });

    const old = await waitFor(() => source.subtaskApproval(thread, task), "early native approval on the parent card");
    const child = await source.resolveSubtaskThread(thread, task);
    expect(child).toBe(old.child);
    expect(source.readOnlySubtasks).toBe(true);
    expect((await source.thread(old.child)).summary).toMatchObject({ parentThreadId: thread, location: { machineId: f.peer.device } });
    expect(await source.subtaskContext(thread, task)).toEqual({ text: taskText, attachments: [], refs: [] });
    const activity = await waitFor(() => source.subtaskActivity(thread, task), "verified subtask activity");
    expect(activity).toMatchObject({ childThreadId: old.child, card: { state: "waiting_approval" } });
    expect(activity.activity.some(row => row.item.id === old.item)).toBe(true);
    expect(activity.activity.some(row => row.item.kind === "brief")).toBe(false);
    expect(source.status().waiting).toContainEqual(expect.objectContaining({
      parentThreadId: thread, subtaskItemId: task, threadId: old.child, waitingFor: "approval",
    }));
    expect((await source.timeline(old.child, 20)).at(-1)?.item).toMatchObject({
      kind: "brief", md: taskText, source: thread, at: expect.stringMatching(/^\d\d:\d\d$/),
    });

    await Bun.write(patchSignal, "");
    const latest = await waitFor(async () => {
      const approval = await source.subtaskApproval(thread, task);
      return approval?.item !== old.item ? approval : undefined;
    }, "replacement native approval on the parent card");
    expect(latest.bind).not.toBe(old.bind);
    await expect(source.decideSubtaskApproval(thread, task, old, "approve_once")).rejects.toMatchObject({ code: "unknown_request" });
    await source.decideSubtaskApproval(thread, task, latest, "approve_once");
    expect(peerStore.item(old.child, latest.item)).toMatchObject({ status: "completed", data: { resolution: { by: keys.device } } });
    const prompt = await waitFor(() => source.subtaskQuestion(thread, task), "native question on the parent card");
    expect(prompt.item.questions).toMatchObject([{ id: "env", prompt: "Which environment?", options: [{ label: "staging" }] }]);
    await waitFor(async () => (await source.machines()).find(machine =>
      machine.id === f.peer.device && machine.clientTaskSend === true), "verified signed follow-up capability");
    const recipient = { item: task, task, attempt, thread: old.child, machine: f.peer.device };
    const diffItem = "itm_task_followup_diff";
    target.threads.get(old.child)!.writer.write({
      item: diffItem, kind: "file_change", status: "completed", ts: Date.now(),
      data: { changes: [{ path: "src/task.ts", diff: "@@ -1 +1 @@\n-old\n+new\n" }] },
    });
    const patch = await waitFor(async () => (await source.subtaskDiffs(thread, recipient))
      .find(change => change.item === diffItem), "signed task diff");
    const note = "Review this change in the delegated attempt";
    await source.sendDiffNotes({
      source: { ...patch, thread: old.child, parent: { thread, attempt: recipient } }, recipient,
      notes: [{ lines: [{ side: "new", number: 1, text: "new", type: "add" }], text: note }],
    }, () => true);
    const followUp = peerStore.items(old.child, "user_message").find(item =>
      item.data.text === `> src/task.ts\n> new L1 + new\n> ${note}`);
    expect(followUp).toMatchObject({ status: "pending", data: { origin: "user", from: keys.device } });
    expect(peerStore.item(old.child, prompt.item.id)?.status).toBe("waiting");
    await source.answerSubtaskQuestion(thread, task, prompt, { env: { selected: ["staging"], other: null } });
    expect(peerStore.item(old.child, prompt.item.id)).toMatchObject({
      status: "completed", data: { answer: { env: { selected: ["staging"] } }, resolution: { by: keys.device } },
    });
    await waitFor(() => peerStore.item(old.child, followUp!.item)?.status === "completed" ? true : undefined,
      "queued diff follow-up dispatched after the question was answered");
    await waitFor(async () => (await source.thread(thread)).summary.subtasks.find(card => card.id === task && card.state === "done"),
      "final parent task state");

    await f.client.connect();
    const revoked = revokeEntry(list, deviceSigner(keys), f.peer.device, Date.now());
    list.append(revoked);
    await f.client.publish(revoked);
    await until(() => identity.checkpoint()?.seq === revoked.seq &&
      !inbox.snapshot().some(entry => entry.request.attempt === attempt), 3000, "revoked target's inbox is cleared");
    expect((await source.thread(old.child)).summary).toMatchObject({ writerRevoked: true, historyUnavailable: true });
    expect(await source.subtaskContext(thread, task)).toBeUndefined();
  } finally {
    live?.stop();
    await target.stop();
    peerStore.close();
    store.close();
    await f.cleanup();
  }
});

test("live timeline captures quote only verified terminal lines and a selected message span", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const { keys } = f.client;
  const secrets = new Map([["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)]]);
  const acceptFrame = testFrameReplayStore();
  f.client.disconnect();
  let live: LiveSession | undefined;
  try {
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return null; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting() {},
      },
    });
    const { bosund, store: daemon } = await f.bosund();
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    const source = live.source;
    live.start();
    await until(() => source.connection() === "connected", 3000, "live client connected");
    const thread = await source.createThread({ machineId: f.machine.device, projectId: f.project.id, runtime: "fake" });
    await waitFor(async () => (await source.threads()).find(row => row.id === thread), "granted thread");
    const writer = bosund.threads.get(thread)!.writer;
    const output = "before\r\nselected fixture α\r\nafter\r";
    const command = { item: "itm_test_output", kind: "command", status: "completed", ts: Date.now(),
      data: { command: { shell: "test fixture" }, output } } as const;
    const running = writer.write({ ...command, status: "running" });
    const rowAt = (item: string, seq: number) => waitFor(async () =>
      (await source.timeline(thread, 20)).find(row => row.item.id === item && row.position.seq === seq), "verified timeline row");
    const bind = (item: string, position: { epoch: number; seq: number }) =>
      ({ item, sourceEpoch: position.epoch, sourceSeq: position.seq });
    await rowAt(command.item, running.seq);
    await expect(source.previewTimelineReference(thread, bind(command.item, running), "terminal"))
      .rejects.toMatchObject({ code: "not_found" });
    const terminal = writer.write(command);
    const outputRow = await rowAt(command.item, terminal.seq);
    expect(outputRow.item).toMatchObject({ kind: "worklog", terminalOutput: true });
    const terminalSource = bind(command.item, outputRow.position);
    expect(await source.previewTimelineReference(thread, terminalSource, "terminal")).toMatchObject({
      text: output, provenance: { ...terminalSource, thread, machine: f.machine.device },
    });
    const terminalInput = { type: "terminal", sourceId: command.item, source: terminalSource, range: [2, 2] } as const;
    const terminalRef = await source.createReference(thread, terminalInput);
    expect(terminalRef).toMatchObject({ label: "终端输出 L2", thread });
    expect(await source.readRef(terminalRef)).toMatchObject({
      type: "terminal", text: "selected fixture α", range: [2, 2],
      provenance: { ...terminalSource, thread, machine: f.machine.device },
    });

    const message = { item: "itm_test_message", kind: "assistant_message", status: "completed", ts: Date.now(),
      data: { text: "before 🐟 **quoted** after" } } as const;
    const msg = writer.write(message);
    await rowAt(message.item, msg.seq);
    const selection = [12, 18] as const;
    const messageSource = bind(message.item, msg);
    const messageInput = { type: "message_text", itemId: message.item, source: messageSource, selection, text: "quoted" } as const;
    expect(message.data.text.slice(...selection)).toBe("quoted");
    await expect(source.createReference(thread, { ...messageInput, text: "invented" })).rejects.toMatchObject({ code: "not_found" });
    const messageRef = await source.createReference(thread, messageInput);
    expect(await source.readRef(messageRef)).toMatchObject({
      type: "message_text", text: "quoted", provenance: { ...messageSource, selection, thread, machine: f.machine.device },
    });
    const whitespace = [9, 10] as const;
    const whitespaceRef = await source.createReference(thread, { ...messageInput, selection: whitespace, text: " " });
    expect(whitespaceRef.label).toBe("消息选区");
    expect(await source.readRef(whitespaceRef)).toMatchObject({
      type: "message_text", text: " ", provenance: { ...messageSource, selection: whitespace },
    });
    await expect(source.createReference(thread, { ...messageInput, selection: [9, 9], text: "" }))
      .rejects.toMatchObject({ code: "not_found" });
    const changed = writer.write({ ...command, data: { ...command.data, output: "changed output" } });
    await rowAt(command.item, changed.seq);
    await expect(source.createReference(thread, terminalInput)).rejects.toMatchObject({ code: "not_found" });
    await expect(source.previewTimelineReference(thread, terminalSource, "terminal")).rejects.toMatchObject({ code: "not_found" });
    await expect(source.readRef({ ...terminalRef, thread: "thr_foreign" })).rejects.toMatchObject({ code: "not_found" });

    await source.sendMessage(thread, "", [], [terminalRef, messageRef]);
    const referenceIds = [terminalRef, messageRef].map(({ ref }) => ({ ref }));
    const delivered = await waitFor(() => f.adapters.find(a => a.delivered.some(message => message.refs?.length === 2))
      ?.delivered.find(message => message.refs?.length === 2), "fake adapter received reference IDs");
    expect(delivered.refs).toEqual(referenceIds);
    expect(daemon.item(thread, delivered.item)?.data.refs).toEqual(referenceIds);
    const visible = await waitFor(async () => (await source.timeline(thread, 20)).find(row => row.item.id === delivered.item), "sent timeline item");
    expect(visible.item).toMatchObject({ kind: "user", refs: referenceIds });
    expect(await source.readRef(terminalRef)).toMatchObject({ text: "selected fixture α" });
    const wire = [...f.relay.store.page(thread, terminal.epoch, terminal.seq - 1, 20)].map(row => row.envelope).join("\n");
    expect(wire).not.toContain("selected fixture");
    expect(wire).not.toContain("quoted");
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
});

test("the live parent card signs a Claude plan revision and an offered-mode approval", async () => {
  const f = await fixture({ signedRelay: true });
  const store = new SqliteProjection();
  const firstPlan = "# Plan\nInspect the result.";
  const revisedPlan = "# Revised plan\nInspect the result and add a regression test.";
  const feedback = "Add a regression test";
  const session = "fixture_child_plan_session";
  const provider = fakeQueryFn(async q => {
    const input = await q.nextInput();
    q.emit(sdk.init(session));
    for (const [i, plan] of [firstPlan, revisedPlan].entries()) {
      const toolUseID = `tu_plan_${i}`;
      q.emit(sdk.assistant(`msg_plan_${i}`, [sdk.toolUse(toolUseID, "ExitPlanMode", { plan })], { session }));
      const decision = await q.canUseTool("ExitPlanMode", { plan }, { toolUseID, requestId: `req_plan_${i}` });
      if (i === 0) expect(decision).toMatchObject({ behavior: "deny", message: expect.stringContaining(feedback) });
      else expect(decision?.behavior).toBe("allow");
    }
    q.emit(sdk.assistant("msg_done", [sdk.text("Revised plan approved.")], { session }),
      sdk.result({ session, ...(input?.uuid && { uuids: [input.uuid] }) }));
  });
  let mcp: AdapterConfig["taskMcp"];
  let live: LiveSession | undefined;
  try {
    const { store: daemonStore } = await f.bosund({
      taskMcp: {
        targets: () => [{
          device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
          projects: [{ id: f.project.id, name: "fixture" }],
          runtimes: [{ id: "claude", loggedIn: true, models: [], limited: false }], policy: "accept",
        }],
        cap: () => "approval_required",
        admit: () => ({ state: "accepted", cap: "approval_required" }),
      },
      openAdapter: async (info, config) => {
        if (info.runtime === "claude") return openClaudeAdapter({ ...config, mode: "approval_required",
          modeCap: "approval_required", permissionMode: "plan", query: provider.fn });
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), { route: { provider: "codex", model: null, mode: "full_access" as const } });
      },
    });
    const thread = await f.createThread("codex", { mode: "auto" });
    const keys = f.client.keys;
    f.client.disconnect();
    const secrets = new Map([
      ["device-signing-key", b64u(keys.sign.seed)], ["device-encryption-key", b64u(keys.box.secretKey)],
    ]);
    let saved: string | null = null;
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      secureStore: {
        async get(slot) { return secrets.get(slot) ?? null; },
        async set(slot, value) { secrets.set(slot, value); },
      },
      localStore: {
        async getSetting() { return saved; },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
        async setSetting(_account, _key, value) { saved = value; },
      },
    });
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    const source = live.source;
    live.start();
    await waitFor(async () => (await source.threads()).find(summary => summary.id === thread), "verified parent thread");
    await source.sendMessage(thread, "hold parent");
    const broker = await waitFor(() => mcp, "task broker");
    const spawned = await broker.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "claude", text: "Review the plan",
    }, 1, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawned.content[0]!.text);

    async function readPlan(markdown: string) {
      return waitFor(async () => {
        const record = await source.subtaskApproval(thread, task);
        return record?.kind === "plan_review" && record.markdown === markdown ? record : undefined;
      }, "verified plan in the parent card");
    }

    const first = await readPlan(firstPlan);
    expect(first).toMatchObject({ attempt, modes: ["read_only", "approval_required"] });
    expect(await source.resolveSubtaskThread(thread, task)).toBe(first.child);
    expect(source.readOnlySubtasks).toBe(true);
    await expect(source.decideSubtaskApproval(thread, task, { ...first, planHash: "wrong" },
      "approve_once", { mode: "approval_required" })).rejects.toMatchObject({ code: "unknown_request" });
    await source.decideSubtaskApproval(thread, task, first, "decline", { feedback });
    expect(daemonStore.item(first.child, first.item)).toMatchObject({
      status: "declined", data: { resolution: { decision: "decline", by: keys.device } },
    });
    expect(daemonStore.items(first.child, "user_message", "completed")).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ text: feedback, origin: "user", from: keys.device }),
    }));

    const revised = await readPlan(revisedPlan);
    expect(revised.item).not.toBe(first.item);
    await expect(source.decideSubtaskApproval(thread, task, first, "approve_once", { mode: "approval_required" }))
      .rejects.toMatchObject({ code: "unknown_request" });
    await expect(source.decideSubtaskApproval(thread, task, revised, "approve_once", { mode: "auto" }))
      .rejects.toMatchObject({ code: "choice_not_offered" });
    await source.decideSubtaskApproval(thread, task, revised, "approve_once", { mode: "approval_required" });
    expect(daemonStore.item(revised.child, revised.item)).toMatchObject({
      status: "completed", data: { resolution: { decision: "approve_once", by: keys.device, mode: "approval_required" } },
    });
    await waitFor(async () => (await source.thread(thread)).summary.subtasks.find(card => card.id === task && card.state === "done"),
      "settled plan child");
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
  }
});

test("native session usage reaches the client in sealed hourly and daily ranges and survives key rotation", async () => {
  const f = await fixture({ signedRelay: true, pageSize: 1 });
  const store = new SqliteProjection();
  const { list, keys: reader } = f.client;
  let now = Date.parse("2026-11-25T09:00:00.000Z");
  const root = join(f.dir, "usage-fixture");
  const claudeProjects = join(root, "projects");
  const executable = join(root, "claude");
  const nativeLabel = "private-login-fixture@example.test";
  const privateProject = "/fixture-private-project";
  const model = "claude-sonnet-4-6";
  const readerKeys = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  const settings = new Map<string, string>();
  const received: string[] = [];
  let live: LiveSession | undefined;
  let service: InventoryService | undefined;

  const inventoryFixture = join(import.meta.dir, "../../apps/bosund/src/inventory/fixtures");
  const filter = { machineId: f.machine.device, runtime: "Claude Code" };
  const claimed = (native: string) => Bun.write(join(root, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: native, emailAddress: nativeLabel } }));
  async function sendUsageGrants(grants: GrantEnvelope[]) {
    for (const grant of grants) {
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(m => m.t === "granted" && m.to === grant.to && m.key === grant.key),
        3000, "usage grant stored");
    }
  }

  async function activateUsageKey(key: string) {
    const activated = keyActiveEntry(list, deviceSigner(reader), key, now);
    list.append(activated);
    await f.client.publish(activated);
  }

  try {
    mkdirSync(claudeProjects, { recursive: true });
    await Bun.write(executable, `#!/bin/sh
case "$1" in
  --version) echo "2.1.325" ;;
  auth) echo '{"loggedIn":true,"email":"${nativeLabel}","authMethod":"claude.ai"}' ;;
esac
`);
    chmodSync(executable, 0o700);
    for (const [index, account] of ["native-fixture-a", "native-fixture-b"].entries()) {
      function assistantEvent(id: string, at: number, input: number, output: number) {
        return {
          type: "assistant", timestamp: new Date(at).toISOString(), cwd: privateProject,
          sessionId: `session-${index}`, requestId: `request-${id}`,
          message: { id, model, content: [{ type: "text", text: "secret fixture transcript" }],
            usage: { input_tokens: input, cache_read_input_tokens: 25,
              cache_creation_input_tokens: 5, output_tokens: output, output_tokens_details: { thinking_tokens: 12 },
              ...(index === 0 && { speed: "standard" }) } },
        };
      }
      const rows = [
        { type: "session-owner", accountUuid: account, sessionId: `session-${index}` },
        ...(index === 0 ? [
          assistantEvent("message-42-days", now - 42 * 86_400_000, 60, 20),
          assistantEvent("message-16-days", now - 16 * 86_400_000, 50, 15),
        ] : []),
        assistantEvent(`message-${index}`, now - index * 3_600_000 - 1000, (index + 1) * 100, 30),
      ];
      await Bun.write(join(claudeProjects, `account-${index}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    }
    const usage = service = new InventoryService({
      paths: inventoryPaths(join(root, "bosun")), env: { HOME: root, PATH: root },
      sources: { claudeProjects: [claudeProjects], codexSessions: [join(inventoryFixture, "codex/sessions")] },
      probe: { extraDirs: [], extraCandidates: {} }, timeZone: "UTC", now: () => now,
    });
    for (const [native, utilization] of [["native-fixture-b", 0.75], ["native-fixture-a", 0.25]] as const) {
      await claimed(native);
      await usage.refreshRuntimes();
      usage.quotaSink()({ runtime: "claude", at: now, status: "allowed", window: "five_hour",
        resetsAt: now + 60_000, utilization });
    }
    const material = committedAccountKey(f.account, f.accountMaterial);
    await sendUsageGrants([reader, f.machine, f.peer].map(device =>
      buildGrant(material, { id: device.device, box: device.box.publicKey }, reader, list)).concat(
      buildGrant(material, { id: f.account, box: list.accountKeys.rbox }, reader, list)));
    await activateUsageKey(material.key);
    const acceptFrame = testFrameReplayStore();
    const identity = await ClientIdentity.load({
      devJoin: { enabled: true, account: f.account },
      localStore: {
        async getSetting(_account, key) { return settings.get(key) ?? null; },
        async setSetting(_account, key, value) { if (value === null) settings.delete(key); else settings.set(key, value); },
        async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      },
      secureStore: {
        async get(key) { return readerKeys.get(key) ?? null; },
        async set(key, value) { readerKeys.set(key, value); },
      },
    });
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", event => received.push(String(event.data)));
        return socket;
      },
    });
    live.start();
    // Restore the two explicitly imported sources, including historical Codex sessions without an installed CLI.
    await usage.importUsage(["claude", "codex"]);
    const daemon = await f.bosund({ discovery: { name: "Usage fixture", inventory: usage, allowUsageImport: true }, now: () => now });
    const machinesWithHistory = (changedFrom?: string) => waitFor(async () => {
      const machines = await live!.source.machines();
      const machine = machines.find(m => m.id === f.machine.device);
      const report = machine?.usage;
      // History can arrive before the initial runtime inventory or live presence.
      return machine?.online && machine.runtimes?.some(runtime => runtime.id === "claude") &&
        report?.history && !report.accounts.some(row => row.id === changedFrom) ? machines : undefined;
    }, "verified usage history");
    const machines = await machinesWithHistory();
    const report = usageHistory(machines, filter, now)!;
    const measured = totals(report.usage, filter, report.days);
    expect(measured).toMatchObject({ tokens: 420, input: 360, output: 60, days: 14 });
    expect(measured.cost).toBeCloseTo(0.001875, 10);
    expect(report.usage.map(row => row.fastExtraUsd)).toEqual(expect.arrayContaining([0, undefined]));
    expect(report.lastScanAt).toBe(now);
    expect(report.hasPrice).toBe(true);
    expect(report.stale).toBe(false);
    const hourly = usageHistory(machines, filter, now, "24h")!;
    expect(hourly.buckets).toHaveLength(24);
    expect(hourly.usage.map(row => [row.day, row.inputTokens]).sort()).toEqual([
      ["2026-11-25T07:00:00.000Z", 230], ["2026-11-25T08:00:00.000Z", 130],
    ]);
    const hourlyModels = detailRows(hourly.usage, filter, "model", "cost", id => id);
    // The share is of the total cost (0.001875): usage with no model breakdown stays in the denominator.
    expect(hourlyModels).toMatchObject([{ label: model, costBasis: "api-equivalent" }]);
    expect(hourlyModels[0]?.share).toBeCloseTo(0.0018525 / 0.001875, 9);
    expect(hourlyModels[0]?.cost).toBeCloseTo(0.0018525, 12);
    for (const [range, buckets, tokens] of [["7d", 7, 420], ["30d", 30, 515], ["90d", 90, 625]] as const) {
      const selectedRange = usageHistory(machines, filter, now, range)!;
      expect(selectedRange.buckets).toHaveLength(buckets);
      expect(totals(selectedRange.usage, filter, selectedRange.buckets).tokens).toBe(tokens);
      expect(detailRows(selectedRange.usage, filter, "model", "tokens", id => id)).toMatchObject([
        { label: model, runtimes: ["Claude Code"], tokens, share: 1 },
      ]);
    }
    expect(usageHistory(machines, filter, now + 31 * 60_000)?.stale).toBe(true);
    const allRuntimes = usageHistory(machines, { ...filter, runtime: null }, now)!;
    expect(allRuntimes.usage.find(row => row.runtime === "Codex")).toMatchObject({ inputTokens: 302_000, outputTokens: 250 });
    expect(detailRows(allRuntimes.usage, { ...filter, runtime: null }, "model", "tokens", id => id)).toMatchObject([
      { label: "gpt-6.1-sol", runtimes: ["Codex"], tokens: 301_150, share: 301_150 / 302_670 },
      { label: "gpt-6.2-astra", runtimes: ["Codex"], tokens: 1_100, share: 1_100 / 302_670 },
      { label: model, runtimes: ["Claude Code"], tokens: 420, share: 420 / 302_670 },
    ]);
    const claudeAccounts = report.usage.map(row => row.account);
    expect(new Set(claudeAccounts).size).toBe(2);
    expect(report.usage.map(row => row.inputTokens).sort((a, b) => a - b)).toEqual([130, 230]);
    const selected = { ...filter, account: claudeAccounts[0]! };
    expect(usageHistory(machines, selected, now)?.usage).toHaveLength(1);
    const quotaRows = usageQuota(machines, "connected", filter, now)[0]?.runtimes?.[0]?.accounts;
    expect(quotaRows?.map(row => row.windows[0]?.remaining).sort()).toEqual([0.25, 0.75]);
    expect(quotaRows?.map(row => row.windows[0]?.observedAt)).toEqual([now, now]);
    expect(usageQuota(machines, "connected", selected, now)[0]?.runtimes?.[0]?.accounts).toHaveLength(1);
    expect(usageQuota(machines, "connected", selected, now + 60_000)[0]?.runtimes?.[0]?.accounts?.[0]?.windows).toEqual([]);

    const envelope = received.map(line => JSON.parse(line)).findLast(row => row.t === "disc" && row.author === f.machine.device);
    const ring = new Keyring(f.account);
    expect(() => openDiscovery(envelope, { list, accountKeys: ring })).toThrow("no account key k1");
    ring.add(material);
    const plaintext = JSON.stringify(openDiscovery(envelope, { list, accountKeys: ring }).inventory.usage);
    for (const value of [nativeLabel, privateProject, "secret fixture transcript", "native-fixture-a", "acct_", "session-0"]) {
      expect(plaintext).not.toContain(value);
      expect(received.join("\n")).not.toContain(value);
    }
    expect(plaintext).toContain(model);
    expect(received.join("\n")).not.toContain(model);
    expect(received.join("\n")).not.toContain(claudeAccounts[0]!);
    expect(f.adapters).toHaveLength(0);

    now += 5000;
    const rotated = accountKey({ list, author: reader, at: now });
    list.append(JSON.parse(JSON.stringify(rotated.entry)));
    await f.client.publish(rotated.entry);
    await until(() => daemon.identity.list.currentAccountKey === rotated.material.key, 3000, "daemon knows pending key");
    await sendUsageGrants(rotated.grants);
    // A signed command to the same socket fences the pending grant's delivery.
    expect(await f.client.call({
      op: "policy_set", source: f.peer.device, decision: "reject", maxMode: "read_only",
      projects: [f.project.id], runtimes: ["codex"], ifRevision: 0,
    })).toMatchObject({ outcome: "accepted", revision: 1 });
    expect(received.map(line => JSON.parse(line)).some(message =>
      message.t === "disc" && message.key === rotated.material.key)).toBe(false);
    expect(daemon.identity.list.activeAccountKey).toBe(material.key);
    expect(usageHistory(await live.source.machines(), filter, now)?.usage.map(row => row.account)).toEqual(claudeAccounts);

    await activateUsageKey(rotated.material.key);
    const replaced = usageHistory(await machinesWithHistory(claudeAccounts[0]!), filter, now)!;
    expect(replaced.lastScanAt).toBe(report.lastScanAt);
    expect(f.logs).not.toContain("runtime discovery rejected code=stale_key");
    expect(replaced.usage.map(row => row.account)).not.toContain(claudeAccounts[0]!);
    expect(totals(replaced.usage, filter, replaced.days).tokens).toBe(420);
    expect(detailRows(replaced.usage, filter, "model", "tokens", id => id)).toMatchObject([{ label: model, tokens: 420 }]);
    await expect(identity.openMachineDiscovery(envelope)).rejects.toMatchObject({ code: "unknown_key" });
  } finally {
    live?.stop();
    store.close();
    await f.cleanup();
    service?.close();
  }
}, 15_000);
