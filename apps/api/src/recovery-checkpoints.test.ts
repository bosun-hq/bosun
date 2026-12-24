import { expect, test } from "bun:test";
import { canonicalize } from "@bosun/crypto";
import {
  accountKey, buildGrant, committedAccountKey, createAccount, createDevice, createRecoveryReplacement, DeviceList,
  entryHash, genesisEntry, joinRequest, openGrant, recoveryRotateEntry,
} from "@bosun/identity";
import { b64u, fromB64u } from "@bosun/protocol";
import { sql } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgStore } from "./pg-store.ts";
import { initializeRecoveryCheckpointLedger, RotationPersistence } from "./recovery-checkpoints.ts";
import { Store } from "./store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

async function bind(store: Store | PgStore, account: string) {
  if (store instanceof Store) {
    store.db.run('INSERT INTO relay_accounts ("accountId","userId","createdAt") VALUES (?, ?, 0)', [account, account]);
  } else {
    await store.db.execute(sql`INSERT INTO relay_accounts ("accountId","userId","createdAt") VALUES (${account}, ${account}, 0)`);
  }
}

async function recoveryCheckpoints(store: Store | PgStore, beforeRotation: Store | PgStore) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-rotation-checkpoints-"));
  const path = join(dir, "independent.sqlite");
  const persistence = new RotationPersistence(store, path);
  const restored = new RotationPersistence(beforeRotation, path);
  const restarted = new RotationPersistence(store, path);
  try {
    initializeRecoveryCheckpointLedger(path);
    expect(() => initializeRecoveryCheckpointLedger(path)).toThrow();
    await persistence.verify();
    expect(persistence.available).toBe(true);
    const { keys: current } = createAccount();
    const { account } = current;
    const author = createDevice("client");
    const list = new DeviceList(account);
    list.append(genesisEntry(current, joinRequest(author, account), 1));
    const original = accountKey({ list, author, at: 2 });
    list.append(original.entry);
    for (const target of [store, beforeRotation]) {
      await bind(target, account);
      for (const entry of list.entries) {
        await target.devAppend(account, entry.seq, entryHash(entry), canonicalize(entry), entry.at);
      }
    }

    const grant = (reader: Uint8Array) => buildGrant(
      committedAccountKey(account, original.material), { id: account, box: reader }, author, list,
    );
    const zero = grant(current.rbox.publicKey);
    const oldText = canonicalize(zero);
    expect(await store.grantWithCommit(account, account, zero.key, zero.to, zero.author, oldText, 2)).toBe("stored");
    const candidates = Array.from({ length: 3 }, () => {
      const { keys: replacement } = createRecoveryReplacement(account);
      const entry = recoveryRotateEntry(list, { current, replacement, author, at: 3 });
      return { replacement, entry, hash: entryHash(entry), envelope: canonicalize(entry) };
    });
    const aborted = candidates[2]!;
    await expect(async () => store.recoveryAbort({
      account, seq: aborted.entry.seq, hash: aborted.hash, envelope: aborted.envelope, now: 3,
    }, () => { throw new Error("fixture abort witness write failed"); })).toThrow("fixture abort witness write failed");
    expect(await store.isRecoveryAborted(account, aborted.entry.seq, aborted.hash)).toBe(false);
    expect(await persistence.abort(aborted.entry, aborted.hash, aborted.envelope, 3)).toEqual({ result: "never_applies" });
    expect(await persistence.abort(aborted.entry, aborted.hash, aborted.envelope, 3)).toEqual({ result: "never_applies" });
    expect(await persistence.commit(aborted.entry, aborted.hash, aborted.envelope, 3)).toBe("aborted");
    expect(await store.devEntry(account, aborted.entry.seq)).toBeNull();
    // Restoring to before an abort fence must be refused even before any rotation commits.
    await expect(restored.verify()).rejects.toThrow("Recovery witness disagrees with the account database");

    const failed = candidates[0]!;
    await expect(async () => store.recoveryAppend({
      account, generation: failed.entry.generation, seq: failed.entry.seq,
      prev: fromB64u(failed.entry.prev), hash: failed.hash, envelope: failed.envelope, now: 3,
    }, () => { throw new Error("fixture witness write failed"); })).toThrow("fixture witness write failed");
    expect(await store.devEntry(account, failed.entry.seq)).toBeNull();

    const decisions = await Promise.all(candidates.slice(0, 2).map(({ entry, hash, envelope }) => persistence.commit(entry, hash, envelope, 3)));
    expect([...decisions].sort()).toEqual(["seq_conflict", "stored"]);
    const winner = candidates[decisions.indexOf("stored")]!;
    expect(await persistence.abort(winner.entry, winner.hash, winner.envelope, 4)).toEqual({
      result: "applied", head: { seq: winner.entry.seq, hash: b64u(winner.hash) },
    });
    expect(await store.isRecoveryAborted(account, winner.entry.seq, winner.hash)).toBe(false);
    expect(await persistence.abort(aborted.entry, aborted.hash, aborted.envelope, 4)).toEqual({ result: "never_applies" });
    list.append(winner.entry);
    expect(await store.devEntry(account, winner.entry.seq)).toEqual({
      seq: winner.entry.seq, hash: winner.hash, envelope: winner.envelope,
    });
    expect(await store.grantWithCommit(account, account, zero.key, zero.to, zero.author, oldText, 4))
      .toBe("stale_recovery_generation");
    expect((await store.accountGrantRecipients(account, zero.key)).has(account)).toBe(true);
    const rotated = grant(winner.replacement.rbox.publicKey);
    const rotatedText = canonicalize(rotated);
    const finalGrant = () => store.grantWithCommit(account, account, rotated.key, rotated.to, rotated.author, rotatedText, 4,
      undefined, undefined, rotated.recoveryGeneration);
    expect(await finalGrant()).toBe("stored");
    expect(await finalGrant()).toBe("duplicate");
    const stored = Array.from(await store.grantsFor(account, { account, scope: account }));
    expect(stored.map(row => row.envelope)).toEqual([oldText, rotatedText]);
    expect(stored[1]!.n).toBeGreaterThan(stored[0]!.n);
    for (const row of stored) {
      expect(openGrant(JSON.parse(row.envelope), { list, reader: winner.replacement }).secret).toEqual(original.material.secret);
    }

    persistence.close();
    await restarted.verify();
    expect(restarted.available).toBe(true);
    await expect(restored.verify()).rejects.toThrow("Recovery witness disagrees with the account database");
    await expect(new RotationPersistence(store).verify()).rejects.toThrow("Rotated accounts require their independent recovery witness");
  } finally {
    persistence.close();
    restored.close();
    restarted.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("SQLite witnesses rotation independently and preserves escrow slots across generations", async () => {
  const store = new Store(":memory:");
  const before = new Store(":memory:");
  try { await recoveryCheckpoints(store, before); }
  finally {
    store.close();
    before.close();
  }
});

test.skipIf(!testPostgresUrl)("PostgreSQL serializes witnessed rotations and rejects older recovery state", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const beforeDatabase = await testPostgresDatabase(testPostgresUrl!);
  let store: PgStore | undefined;
  let before: PgStore | undefined;
  try {
    store = await testPostgresStore(database.url);
    before = await testPostgresStore(beforeDatabase.url);
    await recoveryCheckpoints(store, before);
  } finally {
    await store?.close();
    await before?.close();
    await database.close();
    await beforeDatabase.close();
  }
});
