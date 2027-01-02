import { expect, test } from "bun:test";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest,
  signThreadDeleted, threadKey, verifyThreadDeleted,
} from "@bosun/identity";
import { b64u, buildRecord, EMPTY_META_CURSOR, extendMetaCursor, genesisHash, signMetaCheckpoint } from "@bosun/protocol";
import { Database } from "bun:sqlite";
import { sealBlob } from "@bosun/crypto";
import { ThreadPurge } from "./thread-purge.ts";
import { BlobService } from "./blobs.ts";
import { blobUsage, pgQuery } from "./meta-retention.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { relayAccounts } from "./accounts.ts";
import { createPostgres } from "./postgres.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { STORE_FORMAT, Store } from "./store.ts";

const script = fileURLToPath(new URL("./import-sqlite.ts", import.meta.url));

function runImport(path: string, args: string[], databaseUrl?: string, latest?: string) {
  const secret = databaseUrl ? `${path}.target-url` : undefined;
  if (secret && databaseUrl) writeFileSync(secret, databaseUrl, { mode: 0o600 });
  try {
    return Bun.spawnSync([process.execPath, script, ...args], {
      env: { ...Bun.env, BOSUN_ACCOUNT_SQLITE_SNAPSHOT: path, BOSUN_ACCOUNT_DATABASE_URL_FILE: secret,
        BOSUN_ACCOUNT_DELETION_JOURNAL_SNAPSHOT: latest },
      stdout: "pipe",
      stderr: "pipe",
    });
  } finally {
    if (secret) rmSync(secret, { force: true });
  }
}

test("SQLite import dry run reports row totals without a PostgreSQL connection or row contents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-import-"));
  try {
    const path = join(dir, "snapshot.db");
    const store = new Store(path);
    store.setLastSeen("account", "fixture-device", Date.now());
    store.close();
    const before = await Bun.file(path).bytes();

    const result = runImport(path, ["--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ event: "dry_run", tables: { relay_presence: 1 } });
    expect(result.stdout.toString()).not.toContain("fixture-device");
    expect(await Bun.file(path).bytes()).toEqual(before);

    const actual = runImport(path, []);
    expect(actual.exitCode).toBe(1);
    expect(actual.stderr.toString()).toContain("BOSUN_ACCOUNT_DATABASE_URL_FILE");

    const old = new Store(path);
    old.db.query("UPDATE store_meta SET value = ? WHERE key = 'format'").run(String(STORE_FORMAT - 1));
    old.close();
    const unsupported = runImport(path, ["--dry-run"]);
    expect(unsupported.exitCode).toBe(1);
    expect(unsupported.stderr.toString()).toContain("current relay SQLite format");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!testPostgresUrl)("SQLite import is atomic, repeatable, and preserves auth, ciphertext and cursor high-water marks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-import-pg-"));
  const target = await testPostgresDatabase(testPostgresUrl!);
  const pg = createPostgres(target.url);
  try {
    const path = join(dir, "snapshot.db");
    const store = new Store(path);
    const auth = relayAccounts(store, {
      origin: "http://127.0.0.1", secret: crypto.randomUUID() + crypto.randomUUID(),
    }, {
      announce: () => { throw new Error("unexpected announcement"); },
      sponsorOnline: () => false,
      listOf: () => { throw new Error("unexpected device-list lookup"); },
      disable: () => {},
      load: () => { throw new Error("unexpected load lookup"); },
      now: Date.now,
    });
    await auth.ready;
    const stamp = "2026-11-26T00:00:00.123Z";
    store.db.run('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
      ["fixture-user", "Fixture User", "fixture@example.invalid", 1, stamp, stamp]);
    store.db.run('INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)',
      ["fixture-session", "bad-date", "fixture-session-token", stamp, stamp, "fixture-user"]);
    store.db.run("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["fixture-account", "fixture-thread", 1, 1, new Uint8Array([0, 42, 255]), "opaque-ciphertext", 1]);
    store.db.run("INSERT INTO mailbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [7, "fixture-account", "fixture-message", "recipient", "sender", "", 1, 20, 4, 6, null]);
    store.db.run("UPDATE sqlite_sequence SET seq = 19 WHERE name = 'mailbox'");
    const checkpoint = '{"t":"meta_checkpoint","parts":[{"blob":"opaque-digest","bytes":32}]}';
    store.db.run("INSERT INTO meta_checkpoints VALUES (?, ?, ?, ?, ?, ?)",
      ["fixture-account", "fixture-thread", 12, "base-hash", 32, checkpoint]);
    store.db.run("INSERT INTO meta_checkpoint_pins VALUES (?, ?, ?)",
      ["fixture-account", "fixture-thread", "opaque-digest"]);
    store.db.run("INSERT INTO meta_usage VALUES (?, ?, ?, ?)",
      ["fixture-account", "fixture-thread", 3, 128]);
    store.db.run("CREATE TABLE push_registrations (account TEXT, device TEXT, state TEXT, PRIMARY KEY (account, device))");
    store.db.run("CREATE TABLE push_token_owners (token TEXT PRIMARY KEY, account TEXT, device TEXT)");
    store.db.run("CREATE TABLE push_wake_dedupe (account TEXT, writer TEXT, kind TEXT, id TEXT, at INTEGER, PRIMARY KEY (account, writer, kind, id))");
    store.db.run("INSERT INTO push_registrations VALUES (?, ?, ?)", ["fixture-account", "fixture-device", "{}"]);
    store.db.run("INSERT INTO push_token_owners VALUES (?, ?, ?)", ["fixture-token", "fixture-account", "fixture-device"]);
    store.db.run("INSERT INTO push_wake_dedupe VALUES (?, ?, ?, ?, ?)", ["fixture-account", "writer", "wake", "id", 41]);
    store.close();

    const failed = runImport(path, [], target.url);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("invalid timestamp");
    expect(await pg`SELECT id FROM "user"`).toEqual([]);
    expect(await pg`SELECT * FROM relay_sqlite_import`).toEqual([]);

    const repaired = new Database(path);
    repaired.run('UPDATE "session" SET expiresAt = ?', [stamp]);
    repaired.close();

    const imported = runImport(path, [], target.url);
    expect(imported.stderr.toString()).toBe("");
    expect(imported.exitCode).toBe(0);
    expect(JSON.parse(imported.stdout.toString())).toMatchObject({ event: "imported", tables: { user: 1, mailbox: 1 } });

    expect(await pg`SELECT "emailVerified" FROM "user"`).toEqual([{ emailVerified: true }]);
    expect(await pg`SELECT "userId" FROM relay_admin`).toEqual([{ userId: "fixture-user" }]);
    const [session] = await pg<{ expiresAt: Date }[]>`SELECT "expiresAt" FROM "session"`;
    expect(session!.expiresAt.toISOString()).toBe(stamp);
    const [record] = await pg<{ hash: Uint8Array; envelope: string }[]>`SELECT hash, envelope FROM records`;
    expect(Array.from(record!.hash)).toEqual([0, 42, 255]);
    expect(record!.envelope).toBe("opaque-ciphertext");
    expect(await pg`SELECT seq::integer, hash, frame FROM meta_checkpoints`)
      .toEqual([{ seq: 12, hash: "base-hash", frame: checkpoint }]);
    expect(await pg`SELECT thread, blob FROM meta_checkpoint_pins`)
      .toEqual([{ thread: "fixture-thread", blob: "opaque-digest" }]);
    expect(await pg`SELECT rows::integer, bytes::integer FROM meta_usage`)
      .toEqual([{ rows: 3, bytes: 128 }]);
    expect(await pg`SELECT device FROM push_registrations`).toEqual([{ device: "fixture-device" }]);
    expect(await pg`SELECT token FROM push_token_owners`).toEqual([{ token: "fixture-token" }]);
    expect(await pg`SELECT at::integer FROM push_wake_dedupe`).toEqual([{ at: 41 }]);
    const [tombstone] = await pg`SELECT n::integer, acked_at::integer FROM mailbox`;
    expect(tombstone).toEqual({ n: 7, acked_at: 6 });
    const [next] = await pg`INSERT INTO mailbox (account, id, recipient, sender, envelope, created_at, expires_at)
      VALUES ('fixture-account', 'next', 'recipient', 'sender', '', 1, 20) RETURNING n::integer`;
    expect(next).toEqual({ n: 20 });
    const rerun = runImport(path, [], target.url);
    expect(rerun.exitCode).toBe(0);
    expect(JSON.parse(rerun.stdout.toString())).toMatchObject({ event: "already_imported" });
  } finally {
    await pg.close();
    await target.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("restore imports a newer verified deletion journal and refuses a stale or divergent source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-import-deletion-"));
  const older = join(dir, "older.sqlite");
  const latest = join(dir, "latest.sqlite");
  const store = new Store(latest);
  const { keys } = createAccount();
  const reader = createDevice("client"), writer = createDevice("machine");
  const { account } = keys;
  const list = new DeviceList(account);
  try {
    const genesis = genesisEntry(keys, joinRequest(reader, account), 1);
    list.append(genesis);
    const added = addEntry(list, deviceSigner(reader), joinRequest(writer, account), 2);
    list.append(added);
    for (const entry of [genesis, added]) {
      store.devAppend(account, entry.seq, entryHash(entry), JSON.stringify(entry), 1);
    }
    const plan = threadKey({ list, writer });
    const { thread, nonce } = plan.thread;
    for (const grant of plan.grants) {
      store.grantPut(account, thread, grant.key, grant.to, grant.author, JSON.stringify(grant), 1);
    }
    const record = buildRecord({
      thread, epoch: 0, seq: 1, prev: genesisHash(),
      body: { item: "fixture", kind: "assistant_message", ts: 2, status: "completed", data: { text: "synthetic" } },
      writer: { deviceId: writer.device, signingSeed: writer.sign.seed }, threadKey: { id: plan.key.key, key: plan.key.secret },
    });
    store.append(thread, 0, 1, record.hash, writer.device, JSON.stringify(record.envelope), 2, account);
    const reserve = () => {
      const { blob } = sealBlob(new Uint8Array()).reference;
      const key = `managed/upload/${account}/${thread}/${blob}/${crypto.randomUUID()}`;
      store.db.run(`INSERT INTO relay_blobs (account, blob, thread, object_key, bytes, state, device, expires)
        VALUES (?, ?, ?, ?, 36, 'ready', ?, 1000000)`, [account, blob, thread, key, writer.device]);
      return key;
    };
    const olderObject = reserve();
    // Both input snapshots use the schema that predates the supplemental ledger.
    store.db.run("DROP TABLE IF EXISTS thread_purge_charges");
    store.db.run("VACUUM INTO ?", [older]);
    const laterObject = reserve();
    const stages = [sealBlob(new Uint8Array(2)), sealBlob(new Uint8Array(2))];
    const checkpoint = signMetaCheckpoint({
      v: 0, t: "meta_checkpoint", account, thread, author: writer.device, key: "fixture",
      from: EMPTY_META_CURSOR, base: extendMetaCursor(account, thread, EMPTY_META_CURSOR, b64u(record.hash)),
      ckpt: list.checkpoint(), parts: stages.map(({ reference, ciphertext }) => ({ blob: reference.blob, bytes: ciphertext.byteLength })),
    }, writer.sign.seed);
    store.db.run("INSERT INTO meta_blob_reservations (account, frame, expires, charge) VALUES (?, ?, ?, ?)",
      [account, JSON.stringify(checkpoint), 1000000, 13]);
    const stageKeys = stages.map(({ reference: { blob }, ciphertext }) => {
      const key = `upload/${account}/${blob}/${crypto.randomUUID()}`;
      store.db.run(`INSERT INTO relay_blobs (account, blob, object_key, bytes, state, device, expires, checkpoint_stage)
        VALUES (?, ?, ?, ?, 'ready', ?, 1000000, ?)`, [account, blob, key, ciphertext.byteLength, writer.device, checkpoint.sig]);
      return key;
    });
    const marker = signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 1, hash: b64u(record.hash) });
    store.deletions.admit(account, writer.device, marker);
    const stale = runImport(latest, ["--dry-run"], undefined, older);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).not.toContain(account);

    const dryRun = runImport(older, ["--dry-run"], undefined, latest);
    expect(dryRun.stderr.toString()).toEqual("");
    expect(dryRun.exitCode).toBe(0);
    expect(JSON.parse(dryRun.stdout.toString()).tables).toMatchObject({ thread_deletion_journal: 1, thread_purge_objects: 4 });
    if (testPostgresUrl) {
      const target = await testPostgresDatabase(testPostgresUrl);
      try {
        const imported = runImport(older, [], target.url, latest);
        expect(imported.stderr.toString()).toEqual("");
        expect(imported.exitCode).toBe(0);
        const pg = await testPostgresStore(target.url);
        try {
          const { digest } = verifyThreadDeleted(marker, { list });
          expect(await pg.deletions.lookup(account, thread)).toMatchObject({ digest, state: "pending", position: 1 });
          expect(await pg.grantsFor(reader.device, { account, scope: thread })).toEqual([]);
          await expect(pg.append(thread, 0, 2, record.hash, writer.device, "unused fixture", 3, account))
            .rejects.toMatchObject({ code: "thread_deleted" });
          const deleted: string[] = [];
          const purge = new ThreadPurge(pg.db, () => 100, {
            hasLease: () => false,
            async delete(key) { deleted.push(key); },
          });
          await purge.reconcile();
          expect(await pgQuery(pg.db, "SELECT * FROM records WHERE account = ? AND thread = ?", account, thread)).toEqual([]);
          expect(await pg.deletions.lookup(account, thread)).toMatchObject({ digest, state: "pending" });
          const fresh = sealBlob(new Uint8Array()).reference.blob;
          const service = new BlobService(pg.db, {
            quotaBytes: 85, now: () => 100, active: () => true, uploadUrl: "https://relay.test/v0/blobs/",
            objects: {
              put: async () => { throw new Error("unexpected write"); },
              copy: async () => { throw new Error("unexpected copy"); },
              delete: async () => { throw new Error("unexpected delete"); },
              download: () => { throw new Error("unexpected download"); },
            },
          });
          const reserveFresh = () => service.handle({ account, device: writer.device },
            { v: 0, t: "blob_put", id: "fixture", blob: fresh, bytes: 36 });
          try {
            expect(await reserveFresh()).toMatchObject({ code: "quota" });
            const [usage] = await pgQuery<{ bytes: string }>(pg.db, blobUsage, account, account, account);
            expect(Number(usage?.bytes)).toBe(85);
            await purge.collect();
            await purge.collect();
            expect(await reserveFresh()).toMatchObject({ t: "blob_put_ticket" });
          } finally { service.stop(); }
          expect(deleted.sort()).toEqual([olderObject, laterObject, ...stageKeys].sort());
          expect(await pg.deletions.lookup(account, thread)).toMatchObject({ digest, state: "purged" });
          expect(JSON.parse(runImport(older, [], target.url, latest).stdout.toString()).event).toBe("already_imported");
        } finally { await pg.close(); }
      } finally { await target.close(); }
    }
    // Even an already purged latest journal must reconcile data from the older snapshot.
    // Recreate the supplemental table before opening the historical database for writes.
    const migration = new Store(latest);
    migration.close();
    const purge = new ThreadPurge(store.db, () => 100, { hasLease: () => false, async delete() {} });
    await purge.collect();
    expect(store.deletions.lookup(account, thread)).toMatchObject({ state: "purged" });
    expect(runImport(older, ["--dry-run"], undefined, latest).exitCode).toBe(0);
    store.db.run("UPDATE thread_deletion_journal SET digest = 'bad-fixture' ");
    expect(runImport(older, ["--dry-run"], undefined, latest).exitCode).toBe(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
