import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCommand, newThread, parseThreadDeleteResult, THREAD_DELETE, verifyThreadDeleted,
  type ThreadDeleteCommand,
} from "@bosun/identity";
import { sealBlob } from "@bosun/crypto";
import { commandDigest, resultCommandId } from "@bosun/protocol";
import { attachmentSpool, threadAttachmentSpool } from "./attachments.ts";
import { isImportSuppressed, THREAD_DELETE_SCHEMA_VERSION } from "./eventlog.ts";
import { RemoteRecall } from "./recall/remote.ts";
import { MachineIdentity } from "./identity.ts";
import { deletionPlan, ThreadDeletionWriter, type DeletionDependency } from "./thread-deletion.ts";
import { purgeThreadLocal } from "./thread-deletion-local.ts";
import { SubtaskJournal } from "./subtasks/journal.ts";
import { fixture, fixtureStore, relayUrl, TestClient, until } from "./testing/e2e.ts";
import { ThreadWriter } from "./writer.ts";

const NOW = 100_000;
const edge = (parent: string, child: string, options: Partial<DeletionDependency> = {}): DeletionDependency =>
  ({ parent, child, writer: "local", settled: true, ...options });

test("plans every verified attempt in child-first order and fails before any mixed-writer work", () => {
  const graph = [edge("root", "second"), edge("root", "first"), edge("first", "nested"),
    edge("root", "reservation", { absent: true })];
  expect(deletionPlan("root", "local", graph)).toEqual(["nested", "first", "second", "root"]);
  expect(deletionPlan("first", "local", graph)).toEqual(["nested", "first"]);
  expect(() => deletionPlan("nested", "local", [...graph, edge("upstream", "root", { settled: false })]))
    .toThrow(expect.objectContaining({ code: "busy" }));
  expect(() => deletionPlan("root", "local", [...graph, edge("nested", "remote", { writer: "peer", settled: false })]))
    .toThrow(expect.objectContaining({ code: "busy" }));
  expect(() => deletionPlan("root", "local", [...graph, edge("nested", "remote", { writer: "peer" })]))
    .toThrow(expect.objectContaining({ code: "unavailable" }));
  expect(() => deletionPlan("root", "local", [...graph, edge("nested", "root")]))
    .toThrow(expect.objectContaining({ code: "busy" }));
});

test("authorization, the immutable plan, pending command and scoped suppressions commit together", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store, identity } = await f.bosund();
    const root = await f.createThread("fake");
    const child = await f.createThread("fake");
    const { account, machine, list } = identity;
    const request: ThreadDeleteCommand = { op: THREAD_DELETE, thread: root, expiresAt: NOW + 10, ckpt: list.checkpoint() };
    let now = NOW;
    const deletion = new ThreadDeletionWriter(store, identity, () => now);
    const source = "synthetic-source-binding";
    const scope = { account, writer: machine.device };
    const digest = commandDigest(request);
    const graph = [edge(root, child, { writer: machine.device })];
    const admission = {
      graph: () => graph,
      inspect: (thread: string) => ({ nonce: identity.writerNonce(thread)!, sources: thread === child ? [source] : [] }),
      reauthorize: () => list.requireActive(f.client.keys.device, "client"),
    };
    const record = (id: string, requestDigest = digest) =>
      store.recordProgress(f.client.keys.device, id, requestDigest, root, { kind: "thread_delete" }, now);

    expect(() => deletion.admit(request, digest, {
      ...admission, graph: () => [edge(root, child, { settled: false })],
    }, () => record("busy"))).toThrow(expect.objectContaining({ code: "busy" }));
    expect(() => deletion.admit(request, digest, {
      ...admission, inspect: thread => {
        now = request.expiresAt;
        return admission.inspect(thread);
      },
    }, () => record("expired"))).toThrow(expect.objectContaining({ code: "expired" }));
    now = NOW;
    expect(() => deletion.admit(request, digest, admission, () => {
      record("rolled-back");
      throw new Error("fixture write failed");
    })).toThrow("fixture write failed");
    expect(deletion.roots()).toEqual([]);
    expect(store.pendingCommand(f.client.keys.device, "rolled-back")).toBeNull();
    expect(isImportSuppressed(store.log.db, scope, source)).toBe(false);

    deletion.admit(request, digest, admission, () => record("authorized"));
    expect(deletion.roots()).toEqual([root]);
    expect(store.pendingCommand(f.client.keys.device, "authorized")).toMatchObject({ digest, thread: root });
    expect(isImportSuppressed(store.log.db, scope, source)).toBe(true);
    expect(isImportSuppressed(store.log.db, { account, writer: f.peer.device }, source)).toBe(false);
    expect(store.deletionFenced(root)).toBe(true);
    expect(store.deletionFenced(child)).toBe(true);
    expect(identity.canWriteThread(root)).toBe(false);
    const followup = { ...request, expiresAt: NOW + 100 };
    deletion.admit(followup, commandDigest(followup), {
      ...admission,
      graph: () => { throw new Error("retry must never rebuild the plan"); },
    }, () => record("joined", commandDigest(followup)));
    expect(store.pendingCommand(f.client.keys.device, "joined")?.thread).toBe(root);
    const writer = new ThreadWriter(child, store, identity, () => {});
    expect(() => writer.write({ item: "late", kind: "notice", status: "completed", ts: NOW, data: {} }))
      .toThrow("thread deletion fence");

    const local = store.lastEnvelope(child)!;
    const closed: string[] = [];
    const close = async (thread: string) => { closed.push(thread); };
    expect(await deletion.prepare(root, close, async () => null)).toBeUndefined();
    expect(await deletion.prepare(root, close, async ({ head }) => ({ ...head, hash: "wrong" }))).toBeUndefined();
    expect(await deletion.prepare(root, close, async ({ head }) => ({ ...head, seq: head.seq + 1 }))).toBeUndefined();
    expect(store.lastEnvelope(child)).toEqual(local);
    expect(store.log.db.query("SELECT marker FROM thread_delete_fence WHERE thread = ?").get(child)).toEqual({ marker: null });
    now = request.expiresAt + 1;
    const marker = await deletion.prepare(root, close, async entry => {
      expect(entry.thread).toBe(child);
      return entry.head;
    });
    expect(marker?.thread).toBe(child);
    expect(closed.slice(-2)).toEqual([child, root]);
    expect(verifyThreadDeleted(marker, { list }).marker).toEqual(marker!);
    expect(store.log.db.query("SELECT marker FROM thread_delete_fence WHERE thread = ?").get(root)).toEqual({ marker: null });
  } finally { await f.cleanup(); }
});

test("writer admission refuses queued dispatch and waiting approval without altering history", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store, identity, bosund } = await f.bosund();
    const thread = await f.createThread("fake");
    const canDelete = () => bosund["inspectDeletion"](thread);
    expect(canDelete().nonce).toBe(identity.writerNonce(thread)!);
    const writer = new ThreadWriter(thread, store, identity, () => {});
    for (const body of [
      { kind: "user_message", status: "waiting", data: { dispatch: { state: "unknown" } } },
      { kind: "approval_request", status: "waiting", data: {} },
    ] as const) {
      const item = "fixture_" + body.kind;
      writer.write({ ...body, item, ts: NOW });
      const head = store.lastEnvelope(thread);
      expect(canDelete).toThrow(expect.objectContaining({ code: "busy" }));
      expect(store.lastEnvelope(thread)).toEqual(head);
      expect(store.deletionFenced(thread)).toBe(false);
      writer.write({ ...body, item, status: "cancelled", ts: NOW, data: {} });
    }
    expect(canDelete().nonce).toBe(identity.writerNonce(thread)!);
  } finally { await f.cleanup(); }
});

test("a prepared marker survives restart byte for byte and follows the original authorization", async () => {
  const f = await fixture({ signedRelay: true });
  const dir = mkdtempSync(join(tmpdir(), "bosun-delete-reopen-"));
  let store = fixtureStore(dir);
  try {
    const account = f.account;
    let identity = new MachineIdentity(f.machine, account, store.log.db);
    identity.extendList(f.client.list.entries);
    const { thread, nonce } = newThread(account, f.machine.device);
    store.createThread({ thread, project: null, cwd: dir, runtime: "fake", mode: "read_only", model: null }, NOW);
    identity.createThreadKey(thread, nonce);
    new ThreadWriter(thread, store, identity, () => {}).write({
      item: "itm_thread", kind: "thread", status: "completed", ts: NOW, data: { machine: f.machine.device },
    });

    let deletion = new ThreadDeletionWriter(store, identity, () => NOW);
    const request: ThreadDeleteCommand = { op: THREAD_DELETE, thread, expiresAt: NOW + 5, ckpt: identity.list.checkpoint() };
    deletion.admit(request, commandDigest(request), {
      graph: () => [], inspect: () => ({ nonce, sources: [] }), reauthorize: () => {},
    }, () => {});
    const marker = await deletion.prepare(thread, async () => {}, async ({ head }) => head);
    expect(marker).toBeDefined();
    store.close();

    store = fixtureStore(dir);
    identity = new MachineIdentity(f.machine, account, store.log.db);
    expect(store.log.db.query("PRAGMA user_version").get()).toEqual({ user_version: THREAD_DELETE_SCHEMA_VERSION });
    expect(identity.canWriteThread(thread)).toBe(false);
    deletion = new ThreadDeletionWriter(store, identity, () => NOW + 1000);
    expect(deletion.roots()).toEqual([thread]);
    const replay = await deletion.prepare(thread, async () => {}, async () => { throw new Error("already verified"); });
    expect(JSON.stringify(replay)).toBe(JSON.stringify(marker));
    expect(store.lastEnvelope(thread)).toBeTruthy();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await f.cleanup();
  }
});

test("the live command route authenticates the sender and returns closed dormant results", async () => {
  const f = await fixture({ signedRelay: true });
  const machine = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    const { store, identity } = await f.bosund();
    const thread = await f.createThread("fake");
    const request = { op: THREAD_DELETE, thread, expiresAt: Date.now() + 30_000 };
    const result = await f.client.call(request, { id: "delete-dormant" });
    expect(parseThreadDeleteResult(f.client.replies.get("delete-dormant")?.at(-1)?.body, thread))
      .toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
    const replay = await f.client.call(request, { id: "delete-dormant" });
    expect(replay).toEqual(result);
    await f.client.call({ ...request, extra: true }, { id: "delete-extra" });
    expect(parseThreadDeleteResult(f.client.replies.get("delete-extra")?.at(-1)?.body, thread))
      .toMatchObject({ outcome: "rejected", reason: "invalid" });
    await machine.connect();
    await machine.call(request, { id: "delete-machine" });
    expect(parseThreadDeleteResult(machine.replies.get("delete-machine")?.at(-1)?.body, thread))
      .toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(identity.canWriteThread(thread)).toBe(true);
    expect(store.deletionFenced(thread)).toBe(false);
  } finally {
    machine.disconnect();
    await f.cleanup();
  }
});

test("a signed removal resumes exact status after a lost receipt, purges scoped data and seals one result", async () => {
  const objects = new Map<string, Uint8Array>();
  const markers: string[] = [];
  const statuses: Record<string, unknown>[] = [];
  const replies: string[] = [];
  let allowPurge = false;
  let serviceTime = Date.now();
  const f = await fixture({
    signedRelay: true, deletionFixture: true,
    observeFrame(direction, text) {
      if (direction !== "received") return;
      const msg = JSON.parse(text);
      if (msg.t === "thread_deleted") markers.push(text);
      if (msg.t === "thread_delete_status") statuses.push(msg);
      if (msg.t === "cmd") replies.push(text);
    },
    blobs: {
      uploadUrl: "https://relay.example/v0/blobs/",
      objects: {
        async put(key, bytes) { objects.set(key, bytes.slice()); },
        async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
        async delete(key) {
          if (!allowPurge) throw new Error("fixture storage unavailable");
          objects.delete(key);
        },
        download(key) { return `https://objects.example/${key}`; },
      },
    },
  });
  const blobCall = async (t: string, fields: object) => {
    const id = crypto.randomUUID();
    f.client.ws!.send(JSON.stringify({ v: 0, t, id, ...fields }));
    await until(() => f.client.inbox.some(msg => msg.id === id));
    return f.client.inbox.find(msg => msg.id === id)!;
  };
  const upload = async (thread: string) => {
    const { reference, ciphertext } = sealBlob(new TextEncoder().encode("disposable attachment"));
    const ticket = await blobCall("blob_put", { thread, blob: reference.blob, bytes: ciphertext.length });
    const response = await fetch(`http://127.0.0.1:${f.relay.port}/v0/blobs/${reference.blob}`, {
      method: "PUT", headers: { Authorization: `Bosun-Ticket ${ticket.ticket}` }, body: new Uint8Array(ciphertext),
    });
    expect(response.status).toBe(201);
    expect(await blobCall("blob_commit", { thread, blob: reference.blob })).toMatchObject({ t: "blob_committed" });
    return reference;
  };
  const phase = (thread: string) => f.relay.store.db.query<{ state: string }, [string, string]>(
    "SELECT state FROM thread_deletion_journal WHERE account = ? AND thread = ?",
  ).get(f.account, thread)?.state;
  try {
    const blobFetch = (async (input: string | URL | Request) => {
      const key = new URL(input instanceof Request ? input.url : input).pathname.slice(1);
      const bytes = objects.get(key);
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    }) as typeof fetch;
    const first = await f.bosund({ appendTimeoutMs: 200, now: () => serviceTime, blobFetch });
    const [thread, survivor] = [await f.createThread("fake"), await f.createThread("fake")];
    await first.bosund.uplink.flush(1_000);
    const remove = await upload(thread);
    const keep = await upload(survivor);
    expect(await blobCall("blob_get", { thread: survivor, blob: remove.blob })).toMatchObject({ code: "not_found" });
    expect(new TextDecoder().decode(await first.bosund["blobs"]!.download(thread, remove))).toBe("disposable attachment");
    await expect(first.bosund["blobs"]!.download(survivor, remove)).rejects.toThrow("Blob transfer unavailable");
    const dir = threadAttachmentSpool(attachmentSpool(f.dir), thread);
    const sibling = threadAttachmentSpool(attachmentSpool(f.dir), survivor);
    const source = join(f.dir, "native-source-fixture");
    const workspace = join(f.dir, "project-file-fixture");
    for (const path of [dir, sibling]) {
      mkdirSync(path, { recursive: true });
      await Bun.write(join(path, "local"), "temporary attachment");
    }
    await Bun.write(source, "native source");
    await Bun.write(workspace, "project contents");

    let sawLostReceipt = false;
    const receive = first.bosund["onMessage"].bind(first.bosund);
    first.bosund["onMessage"] = msg => {
      if (msg.t === "thread_delete_state" && msg.thread === thread) {
        sawLostReceipt = true;
        receive({ ...msg, digest: commandDigest({ mismatch: true }), state: "purged" });
        return;
      }
      receive(msg);
    };

    const request = { op: THREAD_DELETE, thread, expiresAt: serviceTime + 30_000 };
    const id = await f.client.command(request, { id: "signed-drop-initial-receipt" });
    await until(() => sawLostReceipt && phase(thread) === "pending", 3_000, "installed marker with lost receipt");
    expect(first.store.lastEnvelope(thread)).toBeTruthy();
    expect(await Bun.file(join(dir, "local")).exists()).toBe(true);
    expect(first.store.ledger(f.client.keys.device, id)).toBeNull();
    expect(f.relay.store.pending(f.machine.device, Date.now(), f.account).map(row => row.id)).toContain(id);
    expect(markers).toHaveLength(1);
    const exactMarker = first.store.log.db.query<{ marker: string }, [string]>(
      "SELECT marker FROM thread_delete_fence WHERE thread = ?",
    ).get(thread)!.marker;
    expect(markers[0]).toBe(exactMarker);
    const { digest } = verifyThreadDeleted(JSON.parse(exactMarker), { list: f.client.list });

    await first.bosund.stop();
    first.store.close();
    const resumed = await f.bosund({ appendTimeoutMs: 200, now: () => serviceTime });
    await until(() => !!resumed.store.log.db.query(
      "SELECT 1 FROM thread_delete_fence WHERE thread = ? AND local_done = 1",
    ).get(thread), 3_000, "durable local retirement");
    expect(statuses).toContainEqual({ v: 0, t: "thread_delete_status", thread, digest });
    expect(markers).toEqual([exactMarker]);
    expect(resumed.store.thread(thread)).toBeNull();
    expect(resumed.store.lastEnvelope(thread)).toBeNull();
    expect(resumed.identity.writerNonce(thread)).toBeUndefined();
    expect(resumed.identity.pendingGrants().every(text => JSON.parse(text).scope !== thread)).toBe(true);
    expect(await Bun.file(join(dir, "local")).exists()).toBe(false);
    expect(await Bun.file(source).text()).toBe("native source");
    expect(await Bun.file(workspace).text()).toBe("project contents");
    expect(resumed.store.lastEnvelope(survivor)).toBeTruthy();
    expect(phase(thread)).toBe("pending");
    expect(resumed.store.ledger(f.client.keys.device, id)).toBeNull();
    expect(f.client.results.get(id)).toBeUndefined();

    const joined = await f.client.command(request, { id: "signed-joined-before-purge" });
    await until(() => !!resumed.store.pendingCommand(f.client.keys.device, joined));
    serviceTime = request.expiresAt + 1;
    allowPurge = true;
    // Make the already-durable object job eligible on the fixture's next startup.
    f.relay.store.db.run("UPDATE thread_purge_objects SET retry_at = 0 WHERE account = ? AND thread = ?", [f.account, thread]);
    f.client.disconnect();
    await f.restartRelay();
    await f.client.connect();

    for (const command of [id, joined]) {
      await f.client.result(command, 4_000);
      expect(parseThreadDeleteResult(f.client.replies.get(command)?.at(-1)?.body, thread)).toMatchObject({
        outcome: "accepted", disposition: "applied", thread,
      });
    }
    expect(phase(thread)).toBe("purged");
    await until(() => !f.relay.store.pending(f.machine.device, Date.now(), f.account)
      .some(row => row.id === id || row.id === joined), 3_000, "request acknowledgements after the sealed results");
    expect(objects.size).toBe(1);
    expect(await blobCall("blob_get", { thread: survivor, blob: keep.blob })).toMatchObject({ t: "blob_get_url" });
    expect(await blobCall("blob_get", { thread, blob: remove.blob })).toMatchObject({ code: "thread_deleted" });

    const result = resumed.store.ledger(f.client.keys.device, id)!.result;
    const resultId = resultCommandId({ from: f.client.keys.device, to: f.machine.device, id });
    const count = () => replies.filter(text => JSON.parse(text).id === resultId).length;
    const prior = count();
    await resumed.bosund.handleCommand({ ...buildCommand({
      list: f.client.list, from: f.client.keys, to: f.machine.device, id, body: request,
    }) });
    await until(() => count() > prior);
    expect(replies.filter(text => JSON.parse(text).id === resultId).every(text => text === result)).toBe(true);

    const fresh = await f.client.call({ ...request, expiresAt: serviceTime + 30_000 }, { id: "signed-fully-completed-new-id" });
    expect(fresh).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(markers).toEqual([exactMarker]);
  } finally { await f.cleanup(); }
}, 15_000);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "retires a signed same-writer cascade child-first and keeps the scratch allocation manageable", async () => {
    const markers: string[] = [];
    const f = await fixture({ signedRelay: true, deletionFixture: true, observeFrame(direction, raw) {
      if (direction === "received" && JSON.parse(raw).t === "thread_deleted") markers.push(JSON.parse(raw).thread);
    } });
    let remote: RemoteRecall | undefined;
    try {
      const { bosund, store, identity } = await f.bosund({ appendTimeoutMs: 200 });
      const scratch = f.newThread();
      expect(await f.client.call({ op: "thread_create", ...scratch, project: null, runtime: "fake" }))
        .toMatchObject({ outcome: "accepted" });
      const thread = scratch.thread;
      const allocation = store.thread(thread)!;
      const file = join(allocation.cwd, "synthetic-scratch-content");
      await Bun.write(file, "keep until independently authorized");

      const child = f.newThread();
      store.createThread({ thread: child.thread, project: null, runtime: "codex", cwd: allocation.cwd,
        mode: "read_only", model: null }, NOW);
      identity.createThreadKey(child.thread, child.nonce);
      new ThreadWriter(child.thread, store, identity, () => {}).write({
        item: "itm_thread", kind: "thread", status: "completed", ts: NOW,
        native: { provider: "codex", thread: "synthetic-native-child" },
        data: { machine: f.machine.device, parent: { thread }, runtime: "codex", mode: "read_only" },
      });
      bosund["flushGrants"]();
      bosund.uplink.kick(child.thread);
      await until(() => !!f.relay.store.head(child.thread, f.account), 3_000, "child genesis");

      const parentWriter = bosund["writer"](thread);
      const card = {
        item: "codex:child:synthetic-native-child", kind: "subagent", status: "running", ts: NOW,
        native: { provider: "codex", thread: "synthetic-native-parent" },
        data: { origin: "native", parent: "synthetic-native-parent", nativeChild: "synthetic-native-child", childThread: child.thread },
      } as const;
      parentWriter.write({ ...card, data: { ...card.data, agentsStates: { "synthetic-native-child": { status: "notFound" } } } });
      const unreconciled = store.lastEnvelope(thread);
      for (const target of [thread, child.thread]) {
        expect(await f.client.call({ op: THREAD_DELETE, thread: target, expiresAt: Date.now() + 30_000 }))
          .toMatchObject({ outcome: "rejected", reason: "busy" });
        expect(store.deletionFenced(target)).toBe(false);
      }
      expect(store.lastEnvelope(thread)).toEqual(unreconciled);
      expect(markers).toEqual([]);
      parentWriter.write({ ...card, status: "completed" });

      const peer = await f.bosund({ machine: f.peer });
      remote = await RemoteRecall.connect({ url: relayUrl(f.relay.port!) }, peer.identity, new AbortController().signal);
      await remote.assertLive(child.thread, f.machine.device);

      const attempts: string[] = [];
      const relay = bosund["relay"]!;
      const send = relay.sendText.bind(relay);
      relay.sendText = text => {
        const msg = JSON.parse(text);
        if (msg.t === "thread_deleted" && msg.thread === child.thread) {
          attempts.push(text);
          if (attempts.length === 1) return true; // The staged marker never reaches the service.
        }
        return send(text);
      };
      expect(await f.client.call({ op: THREAD_DELETE, thread, expiresAt: Date.now() + 30_000 }))
        .toMatchObject({ outcome: "accepted", disposition: "applied", thread });
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toBe(attempts[1]!);
      expect(markers).toEqual([child.thread, thread]);
      await expect(remote.assertLive(child.thread, f.machine.device)).rejects.toThrow("Recall");
      expect(store.lastEnvelope(child.thread)).toBeNull();
      expect(store.lastEnvelope(thread)).toBeNull();
      expect(store.thread(thread)?.scratch).toEqual(allocation.scratch!);
      expect(await Bun.file(file).text()).toBe("keep until independently authorized");
      expect(await f.client.call({ op: "scratch_list" })).toMatchObject({ scratchDirectories: [{ thread, state: "idle" }] });
      expect(await f.client.call({ op: "scratch_remove", thread, expiresAt: Date.now() + 30_000 }))
        .toMatchObject({ outcome: "accepted", disposition: "applied", thread });
      expect(await Bun.file(file).exists()).toBe(false);
    } finally {
      remote?.close();
      await f.cleanup();
    }
  }, 15_000,
);

test("purgeThreadLocal wipes subtask_peer_messages and peer_message/peer_audit outbox effects without touching unrelated threads", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { store, identity } = await f.bosund();
    const parentThread = await f.createThread("fake");
    const childA = await f.createThread("fake");
    const childB = await f.createThread("fake");
    const unrelatedParent = await f.createThread("fake");
    const journal = new SubtaskJournal(store.log.db);

    journal.putParent({
      task: "tsk_a", attempt: "tsk_a.a1", target: f.machine.device, childThread: childA,
      parentThread, parentRun: "run_p", spawnCommand: "cmd_a", since: NOW, requestedAt: NOW, state: "done", current: true,
    });
    journal.putParent({
      task: "tsk_b", attempt: "tsk_b.a1", target: f.machine.device, childThread: childB,
      parentThread, parentRun: "run_p", spawnCommand: "cmd_b", since: NOW, requestedAt: NOW, state: "done", current: true,
    });
    journal.putParent({
      task: "tsk_other", attempt: "tsk_other.a1", target: f.machine.device, childThread: "thr_other_child",
      parentThread: unrelatedParent, parentRun: "run_o", spawnCommand: "cmd_o", since: NOW, requestedAt: NOW, state: "done", current: true,
    });

    journal.insertPeerMessage({
      id: "pmsg_ab", parentThread, fromTask: "tsk_a", fromAttempt: "tsk_a.a1",
      toTask: "tsk_b", toAttempt: "tsk_b.a1", body: "SENSITIVE_PEER_AB", bodyBytes: 17,
      createdAt: NOW, deliveredAt: null, readAt: null,
    });
    journal.insertPeerMessage({
      id: "pmsg_bc", parentThread, fromTask: "tsk_b", fromAttempt: "tsk_b.a1",
      toTask: "tsk_c", toAttempt: "tsk_c.a1", body: "SENSITIVE_PEER_BC", bodyBytes: 17,
      createdAt: NOW, deliveredAt: null, readAt: null,
    });
    journal.insertPeerMessage({
      id: "pmsg_other", parentThread: unrelatedParent, fromTask: "tsk_other", fromAttempt: "tsk_other.a1",
      toTask: "tsk_other2", toAttempt: "tsk_other2.a1", body: "KEEP_OTHER", bodyBytes: 10,
      createdAt: NOW, deliveredAt: null, readAt: null,
    });

    journal.emit({
      kind: "peer_message", messageId: "pmsg_ab", parentThread,
      from: { task: "tsk_a", attempt: "tsk_a.a1" }, to: { task: "tsk_b", attempt: "tsk_b.a1" },
      childThread: childB, wake: true,
    });
    journal.emit({
      kind: "peer_audit", messageId: "pmsg_ab", parentThread,
      from: { task: "tsk_a", attempt: "tsk_a.a1" }, to: { task: "tsk_b", attempt: "tsk_b.a1" },
      bodyBytes: 17, status: "woken",
    });
    journal.emit({
      kind: "peer_message", messageId: "pmsg_bc", parentThread,
      from: { task: "tsk_b", attempt: "tsk_b.a1" }, to: { task: "tsk_c", attempt: "tsk_c.a1" },
      childThread: "thr_c", wake: true,
    });
    journal.emit({
      kind: "peer_audit", messageId: "pmsg_other", parentThread: unrelatedParent,
      from: { task: "tsk_other", attempt: "tsk_other.a1" }, to: { task: "tsk_other2", attempt: "tsk_other2.a1" },
      bodyBytes: 10, status: "queued",
    });

    // Purging childA wipes peer rows/effects involving tsk_a.a1 (from_attempt/to_attempt) while keeping pmsg_bc and pmsg_other
    purgeThreadLocal(store, identity, childA, undefined, () => {});
    expect(journal.peerMessage("pmsg_ab")).toBeNull();
    expect(journal.peerMessage("pmsg_bc")).not.toBeNull();
    expect(journal.peerMessage("pmsg_other")).not.toBeNull();
    expect(journal.effects().filter(({ effect }) => effect.kind === "peer_message" || effect.kind === "peer_audit").map(({ effect }) =>
      "messageId" in effect ? effect.messageId : "")).toEqual(["pmsg_bc", "pmsg_other"]);

    // Purging parentThread wipes all remaining peer rows and effects for parentThread while keeping unrelatedParent intact
    purgeThreadLocal(store, identity, parentThread, undefined, () => {});
    expect(journal.peerMessage("pmsg_bc")).toBeNull();
    expect(journal.peerMessage("pmsg_other")).not.toBeNull();
    expect(journal.effects().filter(({ effect }) => effect.kind === "peer_message" || effect.kind === "peer_audit").map(({ effect }) =>
      "messageId" in effect ? effect.messageId : "")).toEqual(["pmsg_other"]);
  } finally {
    await f.cleanup();
  }
});
