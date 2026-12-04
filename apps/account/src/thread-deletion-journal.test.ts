import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest,
  newThread, parseThreadDeletionsPage, revokeEntry, signThreadDeleted, threadKey, verifyThreadDeleted,
  type DeviceEntry, type ThreadDeleted,
} from "@bosun/identity";
import { b64u, buildRecord, envelopeBytes, genesisHash } from "@bosun/protocol";
import { Store } from "./store.ts";
import { ThreadDeletionJournal } from "./thread-deletion-journal.ts";

const now = 1_795_574_000_000;
const id = b64u(new Uint8Array(16).fill(1));
const request = (after = 0) => ({ v: 0, t: "thread_deletions", id, after });

function enroll(store: Store) {
  const { keys: account } = createAccount();
  const client = createDevice("client"), writer = createDevice("machine");
  const list = new DeviceList(account.account);
  const append = (entry: DeviceEntry) => {
    list.append(entry);
    store.devAppend(list.account, entry.seq, entryHash(entry), JSON.stringify(entry), now);
  };
  append(genesisEntry(account, joinRequest(client, list.account), now));
  append(addEntry(list, deviceSigner(client), joinRequest(writer, list.account), now + 1));
  return { list, client, writer, append };
}

function publish(store: Store, { list, writer }: ReturnType<typeof enroll>) {
  const { thread, key, grants } = threadKey({ list, writer });
  const pin = grants.find(grant => grant.to === writer.device)!;
  store.grantPut(list.account, thread.thread, pin.key, pin.to, pin.author, JSON.stringify(pin), now);
  const record = buildRecord({
    thread: thread.thread, epoch: 0, seq: 1, prev: genesisHash(),
    body: { item: "fixture", kind: "assistant_message", ts: now, status: "completed", data: { text: "synthetic" } },
    writer: { deviceId: writer.device, signingSeed: writer.sign.seed }, threadKey: { id: key.key, key: key.secret },
  });
  store.append(thread.thread, 0, 1, record.hash, writer.device, JSON.stringify(record.envelope), now, list.account);
  return signThreadDeleted(list, writer, thread.thread, thread.nonce, { epoch: 0, seq: 1, hash: b64u(record.hash) });
}

test("authorized admission is durable and exact replay stays pending after a lost reply and restart", () => {
  const path = mkdtempSync(join(tmpdir(), "bosun-thread-deletion-"));
  const db = join(path, "fixture.sqlite");
  let store = new Store(db);
  try {
    const account = enroll(store);
    const other = enroll(store);
    const marker = publish(store, account);
    const otherMarker = publish(store, other);
    const journal = new ThreadDeletionJournal(store);
    const admit = (raw: unknown) => journal.admit(account.list.account, account.writer.device, raw);
    const differentHead = signThreadDeleted(account.list, account.writer, marker.thread, marker.tnonce, { ...marker.head, seq: 2 });
    const neverPublished = newThread(account.list.account, account.writer.device);
    expect(() => admit(differentHead)).toThrow(expect.objectContaining({ code: "head_mismatch" }));
    expect(() => admit(signThreadDeleted(account.list, account.writer, neverPublished.thread, neverPublished.nonce, marker.head)))
      .toThrow(expect.objectContaining({ code: "unknown_thread" }));
    expect(() => admit({ ...marker, sig: otherMarker.sig })).toThrow(expect.objectContaining({ code: "bad_signature" }));
    expect(() => journal.admit(account.list.account, account.client.device, marker)).toThrow(expect.objectContaining({ code: "not_writer" }));
    expect(() => journal.admit(other.list.account, account.writer.device, marker)).toThrow(expect.objectContaining({ code: "wrong_account" }));
    expect(journal.page(account.list.account, request()).head).toBe(0);

    store.db.run(`CREATE TEMP TRIGGER fixture_abort_admission AFTER INSERT ON thread_deletion_journal
      BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
    expect(() => admit(marker)).toThrow("fixture interruption");
    expect(journal.page(account.list.account, request()).head).toBe(0);
    store.db.run("DROP TRIGGER fixture_abort_admission");
    admit(marker); // Ignore the receipt.
    expect(() => admit(differentHead)).toThrow(expect.objectContaining({ code: "thread_deleted" }));
    expect(journal.page(other.list.account, request()).entries).toEqual([]);
    journal.admit(other.list.account, other.writer.device, otherMarker);
    store.db.close();

    store = new Store(db);
    const resumed = new ThreadDeletionJournal(store);
    const { digest } = verifyThreadDeleted(marker, { list: account.list });
    expect(resumed.admit(account.list.account, account.writer.device, marker))
      .toEqual({ v: 0, t: "thread_delete_state", thread: marker.thread, digest, state: "pending" });
    expect(resumed.page(account.list.account, request())).toMatchObject({ head: 1, next: 1, entries: [marker] });
    expect(resumed.page(other.list.account, request())).toMatchObject({ head: 1, next: 1, entries: [otherMarker] });
    expect([...store.page(marker.thread, 0, 0, 10, account.list.account)]).toHaveLength(1);
    expect(store.genesisGrant(account.list.account, marker.thread)).toBeDefined();
    expect(() => resumed.page(account.list.account, request(2))).toThrow(expect.objectContaining({ code: "invalid" }));
  } finally {
    store.db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("revocation prevents new admissions and exact writer retries while admitted markers stay replayable", () => {
  const store = new Store(":memory:");
  try {
    const account = enroll(store);
    const accepted = publish(store, account);
    const pending = publish(store, account);
    const journal = new ThreadDeletionJournal(store);
    journal.admit(account.list.account, account.writer.device, accepted);
    account.append(revokeEntry(account.list, deviceSigner(account.client), account.writer.device, now + 2));
    for (const marker of [accepted, pending]) {
      expect(() => journal.admit(account.list.account, account.writer.device, marker))
        .toThrow(expect.objectContaining({ code: "revoked_device" }));
    }
    const page = journal.page(account.list.account, request());
    expect(page.entries).toEqual([accepted]);
    expect(verifyThreadDeleted(page.entries[0], { list: account.list, source: "authenticated_journal" }).marker).toEqual(accepted);
  } finally {
    store.db.close();
  }
});

test("replay walks the longest bounded prefix in durable order with no gaps or duplicates", () => {
  const store = new Store(":memory:");
  try {
    const account = enroll(store);
    const journal = new ThreadDeletionJournal(store);
    const markers: ThreadDeleted[] = [];
    for (let i = 0; i < 130; i++) {
      const marker = publish(store, account);
      markers.push(marker);
      journal.admit(account.list.account, account.writer.device, marker);
    }

    const first = parseThreadDeletionsPage(journal.page(account.list.account, request()), request());
    expect(first.next).toBeGreaterThan(0);
    expect(first.next).toBeLessThan(128); // The byte limit binds first for v0 markers.
    expect(envelopeBytes({ ...first, next: first.next + 1, entries: [...first.entries, markers[first.next]] })).toBeGreaterThan(32 * 1_024);
    const replayed = [...first.entries];
    let after = first.next;
    while (after < markers.length) {
      const query = request(after);
      const page = parseThreadDeletionsPage(journal.page(account.list.account, query), query);
      expect(page.head).toBe(markers.length);
      replayed.push(...page.entries);
      after = page.next;
    }
    expect(replayed).toEqual(markers);
    expect(journal.page(account.list.account, request(after))).toMatchObject({ head: after, next: after, entries: [] });
  } finally {
    store.db.close();
  }
});


test("a heads row without a matching record cannot authorize deletion", () => {
  const store = new Store(":memory:");
  try {
    const account = enroll(store);
    const marker = publish(store, account);
    store.db.run("DELETE FROM records WHERE account = ? AND thread = ?", [marker.account, marker.thread]);
    expect(() => store.deletions.admit(marker.account, marker.writer, marker))
      .toThrow(expect.objectContaining({ code: "head_mismatch" }));
    expect(store.deletions.page(marker.account, request()).head).toBe(0);
  } finally { store.close(); }
});
