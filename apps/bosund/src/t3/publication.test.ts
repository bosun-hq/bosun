import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openBlob, type BlobReference } from "@bosun/crypto";
import { addEntry, createDevice, deviceSigner, joinRequest, revokeEntry } from "@bosun/identity";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { timelineItem } from "../../../client/src/data/record-view.ts";
import { handoffMessages, resolveT3Resume } from "../../../client/src/data/t3.ts";
import { main, type CliIO } from "../cli.ts";
import { SqliteEventLog } from "../eventlog.ts";
import { runArgv } from "../exec.ts";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";
import { createT3Fixture, FIXTURE } from "./fixture.ts";
import { stableId } from "./map.ts";

type FixtureStore = Awaited<ReturnType<Fixture["bosund"]>>["store"];

let f: Fixture;
afterEach(async () => { await f?.cleanup(); });

async function importFixture(publish = false, attachments = join(f.dir, "attachments")) {
  let stdout = "";
  let stderr = "";
  const io: CliIO = {
    env: { BOSUN_HOME: f.dir, HOME: f.dir },
    out: text => { stdout += text; }, err: text => { stderr += text; },
    run: runArgv, platform: process.platform,
  };
  const args = ["import", "t3", "--json", "--db", join(f.dir, "t3.sqlite"), "--attachments", attachments];
  expect(await main(publish ? [...args, "--publish"] : args, io)).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).not.toContain(FIXTURE.secretText);
  return JSON.parse(stdout);
}

test("an existing staging import publishes only by explicit request and remains read-only after restart", async () => {
  f = await fixture({ signedRelay: true });
  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  const staged = await importFixture();
  const before = await f.bosund();
  expect(before.store.threads()).toHaveLength(0);
  const expected = before.store.log.head(stableId("thread", FIXTURE.parent))!.seq;
  await before.bosund.stop();
  before.store.close();

  source.query(`UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.text', ?) WHERE turn_item_id = 'item-1'`).run("Selected text");
  source.close();
  expect(await importFixture()).toMatchObject({ threads: { changed: 1 }, records: { appended: 1 } });
  expect(await importFixture(true)).toMatchObject({ threads: { unchanged: 2 }, records: { appended: 0 } });
  const { store, bosund } = await f.bosund();
  const threads = store.threads();
  expect(threads).toHaveLength(2);
  const bySource = (sourceId: string) => threads.find(({ thread }) =>
    (store.item(thread, "itm_thread")?.data.importedFrom as { threadId: string }).threadId === sourceId)!.thread;
  const parent = bySource(FIXTURE.parent);
  const child = bySource(FIXTURE.child);
  expect(parent).toMatch(/^thr_[a-z2-7]{26}$/);
  expect(parent).not.toBe(stableId("thread", FIXTURE.parent));
  expect(store.item(child, "itm_thread")?.data.parent).toMatchObject({ thread: parent });
  expect(store.items(child, "user_message")[0]?.data.from).toBe(parent);
  expect(store.items(parent, "task")[0]?.data.childThread).toBe(child);
  expect(store.thread(parent)).toMatchObject({ cwd: "", nativeThread: null, mode: "read_only" });
  expect(bosund.threads.size).toBe(0);

  await f.follow(parent);
  await f.client.waitFor(parent, row => row.data.text === "late follow-up", "sealed T3 history");
  expect(f.client.bodies(parent)[0]).toMatchObject({
    native: { provider: "claude", thread: FIXTURE.nativeId },
    data: { machine: f.machine.device, importedFrom: { source: "t3", threadId: FIXTURE.parent } },
  });
  expect(resolveT3Resume(f.client.bodies(parent)[0])).toEqual({ session: {
    machineId: f.machine.device, provider: "claude", nativeThreadId: FIXTURE.nativeId, cwd: "/work/demo", fork: true,
  } });
  expect(resolveT3Resume(store.item(child, "itm_thread"))).toEqual({ reason: "missing-cwd" });
  const question = f.client.bodies(parent).find(row => row.kind === "question")!;
  expect(question.data.answer).toEqual({ "Which?": "A" });
  expect(timelineItem(question)).toMatchObject({
    kind: "question", state: "answered", answer: { a: { selected: ["A"], other: null } },
    questions: [{ id: "a", prompt: "Which?", options: [{ label: "A" }, { label: "B" }] }],
  });
  expect(handoffMessages(f.client.bodies(parent).flatMap(row => {
    const item = timelineItem(row);
    return item ? [item] : [];
  }))).toEqual([
    { role: "user", text: "Selected text" },
    { role: "assistant", text: "All done." },
    { role: "user", text: "late follow-up" },
  ]);
  expect(f.client.alerts).toEqual([]);
  expect(f.client.bodies(parent).filter(row => row.data.text === "Selected text")).toHaveLength(1);
  expect(JSON.stringify(f.client.bodies(parent))).not.toContain(FIXTURE.secretText);
  expect(JSON.stringify(store.envelopeAt(parent, 0, 1))).not.toContain(FIXTURE.parent);
  expect(f.relay.store.head(stableId("thread", FIXTURE.parent), f.account)).toBeUndefined();
  await until(() => store.uplink(parent).seq === expected, 3000, "published head ACK");
  const laterClient = createDevice("client");
  const enrollment = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(laterClient, f.account), 5);
  f.client.list.append(enrollment);
  await f.client.publish(enrollment);
  const reader = new TestClient(laterClient, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    await reader.connect();
    await reader.fetchGrants();
    await until(() => reader.keyrings.has(parent), 3000, "late client has imported thread grant");
  } finally {
    reader.disconnect();
  }
  expect(await f.client.call({ op: "send", thread: parent, text: "do not start", delivery: "new" }))
    .toMatchObject({ outcome: "rejected", reason: "not_found" });
  expect(f.adapters).toHaveLength(0);
  await bosund.stop();
  store.close();

  expect(await importFixture(true)).toMatchObject({ threads: { unchanged: 2 }, records: { appended: 0 } });
  const restarted = await f.bosund();
  expect(restarted.store.threads().map(row => row.thread).sort()).toEqual([parent, child].sort());
  expect(restarted.store.log.head(parent)?.seq).toBe(expected);
  expect(restarted.bosund.threads.size).toBe(0);
  expect(f.relay.store.head(parent, f.account)?.seq).toBe(expected);
  expect(staged.records.appended).toBeGreaterThan(expected);
});

test("oversized optional metadata keeps the source label and later timeline rows publishable", async () => {
  f = await fixture({ signedRelay: true });
  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  source.query("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?")
    .run("x".repeat(8_000), FIXTURE.parent);
  source.query("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?")
    .run("x".repeat(4 * 1024 * 1024), FIXTURE.child);
  source.query(`UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.attachments[0].name', ?) WHERE turn_item_id = 'item-1'`)
    .run("attachment".repeat(800));
  source.close();
  await importFixture(true);
  const { store } = await f.bosund({ maxRecordBytes: 4096 });
  const parent = store.threads().find(({ thread }) => store.item(thread, "itm_thread")?.data.nativeSessions &&
    store.items(thread, "task").length > 0)!.thread;
  const header = store.item(parent, "itm_thread");
  expect(header?.data.importedFrom).toMatchObject({ source: "t3", threadId: FIXTURE.parent });
  expect(header?.native).toBeUndefined();
  const child = store.threads().find(({ thread }) => thread !== parent)!.thread;
  expect(store.item(child, "itm_thread")?.data).toMatchObject({
    importedFrom: { source: "t3", threadId: FIXTURE.child }, parent: { thread: parent }, nativeSessions: [],
  });
  expect(store.items(parent, "user_message")[0]?.data).toMatchObject({ attachments: [], attachmentsTruncated: 1 });
  await f.follow(parent);
  await f.client.waitFor(parent, row => row.data.text === "late follow-up", "timeline after oversized metadata");
  expect(f.client.alerts).toEqual([]);
});

test("an interrupted sealed publication rolls back its batch and resumes from the previous cursor", async () => {
  f = await fixture({ signedRelay: true });
  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  for (let i = 0; i < 50; i++) {
    source.query(`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, created_at, updated_at, payload_json) VALUES (?, ?, 'user', ?, ?, ?)`)
      .run(`extra-${i}`, FIXTURE.parent, "2026-11-20T11:00:00Z", "2026-11-20T11:00:00Z", JSON.stringify({ text: `Extra row ${i}` }));
  }
  source.close();
  await importFixture(true);
  const initial = new SqliteEventLog(join(f.dir, "state.db"));
  const staged = stableId("thread", FIXTURE.parent);
  const expected = initial.head(staged)!.seq;
  initial.db.run(`CREATE TRIGGER interrupt_publication BEFORE INSERT ON records
    WHEN NEW.thread NOT LIKE 'thr_t3%' AND NEW.seq = 35 BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
  initial.close();

  const first = await f.bosund();
  await until(() => f.logs.some(line => line.includes("T3 publication paused")), 3000, "interrupted batch");
  const cursor = () => first.store.log.db.query<{ published_seq: number }, [string]>(
    "SELECT published_seq FROM t3_publication WHERE staged_thread = ?").get(staged)?.published_seq;
  expect(cursor()).toBe(32);
  const parent = first.store.threads().find(row => first.store.log.head(row.thread)?.seq === 32)!.thread;
  expect(first.store.envelopeAt(parent, 0, 33)).toBeNull();
  await first.bosund.stop();
  first.store.log.db.run("DROP TRIGGER interrupt_publication");
  first.store.close();

  const { store } = await f.bosund();
  await until(() => store.uplink(parent).seq === expected, 3000, "resumed publication");
  await f.follow(parent);
  await until(() => f.client.bodies(parent).length === expected, 3000, "complete verified history");
  expect(f.client.alerts).toEqual([]);
  expect(f.relay.store.head(parent, f.account)?.seq).toBe(expected);
  expect(store.log.head(parent)?.seq).toBe(expected);
});

async function attachmentRelay(quotaBytes?: number) {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  const objects = new Map<string, Uint8Array>();
  let puts = 0;
  f = await fixture({ signedRelay: true, port, blobs: {
    uploadUrl: `https://127.0.0.1:${port}/v0/blobs/`,
    ...(quotaBytes !== undefined && { quotaBytes }),
    objects: {
      async put(key, bytes) { puts++; objects.set(key, bytes.slice()); },
      async copy(source, destination) { objects.set(destination, objects.get(source)!.slice()); },
      async delete(key) { objects.delete(key); },
      download(key) { return `https://objects.example/${key}`; },
    },
  } });
  const blobFetch = (async (input: URL, init?: RequestInit) => {
    expect(input.origin).toBe(`https://127.0.0.1:${port}`);
    return fetch(new URL(input.pathname, `http://127.0.0.1:${port}`), init);
  }) as typeof fetch;
  return { blobFetch, objects, putCount: () => puts };
}

test("revocation pauses imported updates while a live thread rotates and resumes", async () => {
  const { blobFetch, putCount } = await attachmentRelay();
  const signer = deviceSigner(f.client.keys);
  const removed = createDevice("client");
  const added = addEntry(f.client.list, signer, joinRequest(removed, f.account), Date.now());
  f.client.list.append(added);
  await f.client.publish(added);

  const sourcePath = join(f.dir, "t3.sqlite");
  createT3Fixture(sourcePath).close();
  await importFixture(true);
  const original = await f.bosund({ blobFetch });
  const staged = stableId("thread", FIXTURE.parent);
  const publication = (store: FixtureStore) => store.log.db.query<{
    writer_thread: string | null; published_seq: number; through_seq: number;
  }, [string]>("SELECT writer_thread, published_seq, through_seq FROM t3_publication WHERE staged_thread = ?").get(staged);
  await until(() => {
    const row = publication(original.store);
    return typeof row?.writer_thread === "string" && row.published_seq === row.through_seq &&
      original.store.uplink(row.writer_thread).seq === row.published_seq;
  }, 3000, "original imported history acknowledged");
  const { writer_thread: imported, published_seq: head } = publication(original.store)!;
  const live = await f.createThread();
  await until(() => original.store.uplink(live).seq === 1, 3000, "live thread genesis acknowledged");
  await original.bosund.stop();
  original.store.close();

  const source = new Database(sourcePath);
  source.query(`UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.text', ?) WHERE turn_item_id = 'item-1'`).run("Staged after revocation");
  source.close();
  const attachments = join(f.dir, "attachments");
  await mkdir(attachments);
  await Bun.write(join(attachments, `${FIXTURE.attachment}.png`), new Uint8Array([1, 2, 3, 4]));
  expect(await importFixture(true)).toMatchObject({ records: { appended: 1 }, attachments: { resolved: 1 } });

  const revoked = revokeEntry(f.client.list, signer, removed.device, Date.now());
  f.client.list.append(revoked);
  await f.client.publish(revoked);
  const restarted = await f.bosund({ blobFetch });
  await until(() => restarted.store.uplink(live).epoch === 1 && restarted.identity.canWriteThread(live),
    3000, "ordinary writer resumes after the rotated checkpoint");
  expect(restarted.identity.canWriteThread(imported!)).toBe(false);
  await restarted.bosund.stop();

  expect(f.relay.store.head(imported!, f.account)).toMatchObject({ epoch: 0, seq: head });
  expect(restarted.store.log.head(imported!)).toMatchObject({ epoch: 0, seq: head });
  expect(publication(restarted.store)).toMatchObject({ published_seq: head, through_seq: head + 1 });
  expect(restarted.store.log.db.query("SELECT blob, ciphertext FROM t3_publication_blobs WHERE staged_thread = ?").all(staged))
    .toEqual([{ blob: null, ciphertext: null }]);
  expect(putCount()).toBe(0);
});

test("T3 attachment retry reuses one committed BSB0 object and leaves changed or unsafe sources unavailable", async () => {
  const { blobFetch, objects, putCount } = await attachmentRelay();
  const bootstrap = await f.bosund({ blobFetch });
  await bootstrap.bosund.stop();
  bootstrap.store.log.db.run(`CREATE TRIGGER interrupt_blob_commit BEFORE UPDATE ON t3_publication_blobs
    WHEN NEW.ciphertext IS NULL BEGIN SELECT RAISE(ABORT, 'test lost local commit'); END`);
  bootstrap.store.close();

  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  const added = ["changed", "symlink", "missing"].map(id => ({ id, name: `${id}.txt`, mimeType: "text/plain", sizeBytes: 4 }));
  const original = { id: FIXTURE.attachment, name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
  source.query(`UPDATE orchestration_v2_projection_turn_items
    SET payload_json = json_set(payload_json, '$.attachments', json(?)) WHERE turn_item_id = 'item-1'`)
    .run(JSON.stringify([original, ...added]));
  source.close();
  const attachments = join(f.dir, "attachments");
  await mkdir(attachments);
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const originalPath = join(attachments, `${FIXTURE.attachment}.png`);
  await Bun.write(originalPath, bytes);
  await Bun.write(join(attachments, "changed.txt"), bytes);
  await symlink(originalPath, join(attachments, "symlink.txt"));
  await importFixture(true);
  await Bun.write(join(attachments, "changed.txt"), new Uint8Array([4, 3, 2, 1]));

  const first = await f.bosund({ blobFetch });
  await until(() => f.logs.some(line => line.includes("T3 attachment publication paused")), 3000, "lost local BSB0 commit");
  const parent = first.store.threads().find(({ thread }) => first.store.items(thread, "user_message").length === 2)!.thread;
  const item = stableId("item", "item-1");
  const cursor = first.store.log.head(parent)!.seq;
  const candidate = first.store.log.db.query<{ blob: string; ciphertext: Uint8Array }, []>(
    "SELECT blob, ciphertext FROM t3_publication_blobs WHERE blob IS NOT NULL").get()!;
  expect(new TextDecoder().decode(candidate.ciphertext.subarray(0, 4))).toBe("BSB0");
  expect(first.store.item(parent, item)?.data.attachments).toEqual([original, ...added].map(({ id, name, mimeType }) =>
    ({ id: stableId("attachment", id), name, mime: mimeType, size: 4, pending: "upload" })));
  expect(putCount()).toBe(1);
  await first.bosund.stop();
  first.store.log.db.run("DROP TRIGGER interrupt_blob_commit");
  first.store.close();
  await rm(originalPath);

  const { bosund, store } = await f.bosund({ blobFetch });
  await f.follow(parent);
  await until(() => store.uplink(parent).seq === cursor + 1, 3000, "BSB0 reference publication");
  const latest = await f.client.waitFor(parent, row => row.item === item &&
    (row.data.attachments as { blob?: string }[])[0]?.blob === candidate.blob, "verified BSB0 reference");
  const [reference, ...unavailable] = latest.data.attachments as (Partial<BlobReference> & { pending?: string })[];
  expect(unavailable.map(attachment => ({ pending: attachment.pending, blob: attachment.blob })))
    .toEqual(added.map(() => ({ pending: "upload", blob: undefined })));
  expect(reference?.pending).toBeUndefined();
  expect(putCount()).toBe(1);
  const request = "t3-fixture-get";
  f.client.ws!.send(JSON.stringify({ v: 0, t: "blob_get", id: request, blob: candidate.blob }));
  await until(() => f.client.inbox.some(message => message.id === request));
  const download = f.client.inbox.find(message => message.id === request)!;
  expect(download.t).toBe("blob_get_url");
  const key = new URL(String(download.url)).pathname.slice(1);
  expect(openBlob(reference as BlobReference, objects.get(key)!)).toEqual(bytes);
  expect(f.client.alerts).toEqual([]);
  await bosund.stop();
  store.close();

  await rm(join(attachments, "changed.txt"));
  expect(await importFixture(true)).toMatchObject({ records: { appended: 0 } });
  const restarted = await f.bosund({ blobFetch });
  expect(restarted.store.log.head(parent)?.seq).toBe(cursor + 1);
  expect(putCount()).toBe(1);
});

test("an explicit attachment choice stays private until authorized and an edited-away candidate releases the spool", async () => {
  const { blobFetch, objects, putCount } = await attachmentRelay();
  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  source.query(`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_insert(payload_json,
    '$.attachments[#]', json(?)) WHERE turn_item_id = 'item-1'`)
    .run(JSON.stringify({ id: "second", name: "second.txt", mimeType: "text/plain", sizeBytes: 4 }));
  source.close();
  await importFixture(true);

  const privateDir = join(f.dir, "attachments");
  const chosenDir = join(f.dir, "chosen-attachments");
  await Promise.all([mkdir(privateDir), mkdir(chosenDir)]);
  const names = [`${FIXTURE.attachment}.png`, "second.txt"];
  const approved = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])];
  for (const [i, name] of names.entries()) {
    await Bun.write(join(privateDir, name), "private staging");
    await Bun.write(join(chosenDir, name), approved[i]!);
  }
  expect(await importFixture()).toMatchObject({ attachments: { resolved: 2 } });
  const localOnly = await f.bosund({ blobFetch });
  expect(localOnly.store.log.db.query("SELECT attachment FROM t3_publication_blobs").all()).toHaveLength(0);
  expect(putCount()).toBe(0);
  await localOnly.bosund.stop();
  localOnly.store.close();

  expect(await importFixture(true, chosenDir)).toMatchObject({ records: { appended: 0 } });
  const rejectUpload = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  const blocked = await f.bosund({ blobFetch: rejectUpload });
  await until(() => f.logs.some(line => line.includes("T3 attachment publication paused")), 3000, "upload paused");
  const pending = blocked.store.log.db.query<{ ciphertext: Uint8Array | null }, []>(
    "SELECT ciphertext FROM t3_publication_blobs").all();
  expect(pending).toHaveLength(2);
  expect(pending.filter(row => row.ciphertext)).toHaveLength(1);
  expect(putCount()).toBe(0);
  await blocked.bosund.stop();
  blocked.store.close();

  const edited = new Database(join(f.dir, "t3.sqlite"));
  edited.query(`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_remove(payload_json,
    '$.attachments[0]') WHERE turn_item_id = 'item-1'`).run();
  edited.close();
  expect(await importFixture(true, chosenDir)).toMatchObject({ records: { appended: 1 } });
  const restarted = await f.bosund({ blobFetch });
  const parent = restarted.store.threads().find(({ thread }) => restarted.store.items(thread, "user_message").length === 2)!.thread;
  await f.follow(parent);
  const row = await f.client.waitFor(parent, body => body.item === stableId("item", "item-1") &&
    (body.data.attachments as { blob?: string }[]).every(attachment => attachment.blob), "explicitly approved attachments");
  expect(putCount()).toBe(1);
  const committed = [...objects.entries()].filter(([key]) => key.startsWith("blobs/"));
  const references = row.data.attachments as BlobReference[];
  expect(references).toHaveLength(1);
  expect(committed).toHaveLength(1);
  expect(openBlob(references[0]!, committed[0]![1])).toEqual(approved[1]!);
  expect(restarted.store.log.db.query("SELECT blob FROM t3_publication_blobs WHERE attachment = ?")
    .get(stableId("attachment", FIXTURE.attachment))).toEqual({ blob: null });
});

test("a quota refusal does not stop a later attachment that fits", async () => {
  const { blobFetch, putCount } = await attachmentRelay(48);
  const source = createT3Fixture(join(f.dir, "t3.sqlite"));
  source.query(`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_insert(payload_json,
    '$.attachments[#]', json(?)) WHERE turn_item_id = 'item-1'`)
    .run(JSON.stringify({ id: "small", name: "small.txt", mimeType: "text/plain", sizeBytes: 4 }));
  source.close();
  const dir = join(f.dir, "attachments");
  await mkdir(dir);
  await Bun.write(join(dir, `${FIXTURE.attachment}.png`), new Uint8Array(128));
  await Bun.write(join(dir, "small.txt"), new Uint8Array([1, 2, 3, 4]));
  await importFixture(true);
  const { store } = await f.bosund({ blobFetch });
  const parent = store.threads().find(({ thread }) => store.items(thread, "user_message").length === 2)!.thread;
  await f.follow(parent);
  const row = await f.client.waitFor(parent, body => body.item === stableId("item", "item-1") &&
    Boolean((body.data.attachments as { blob?: string }[])[1]?.blob), "small attachment fits the remaining account quota");
  expect((row.data.attachments as unknown[])[0]).toMatchObject({ pending: "upload" });
  expect(putCount()).toBe(1);
});
