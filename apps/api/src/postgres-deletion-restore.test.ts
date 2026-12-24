import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealBlob } from "@bosun/crypto";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest,
  signThreadDeleted, threadKey,
} from "@bosun/identity";
import { b64u, buildRecord, genesisHash } from "@bosun/protocol";
import { BlobService } from "./blobs.ts";
import { blobUsage, pgQuery } from "./meta-retention.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { createPostgres } from "./postgres.ts";
import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { initializeRecoveryCheckpointLedger } from "./recovery-checkpoints.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { ThreadPurge } from "./thread-purge.ts";

test.skipIf(!testPostgresUrl)("a native PG restore reconciles trusted deletion evidence before listen and preserves exact purge work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-pg-deletion-restore-"));
  const source = await testPostgresDatabase(testPostgresUrl!);
  let target: Awaited<ReturnType<typeof testPostgresDatabase>> | undefined;
  let store = await testPostgresStore(source.url);
  const sourceSql = createPostgres(source.url);
  let restored: ReturnType<typeof createPostgres> | undefined;
  let accountService: Awaited<ReturnType<typeof startPostgresAccount>> | undefined;

  const { keys } = createAccount();
  const { account } = keys;
  const reader = createDevice("client"), writer = createDevice("machine");
  const list = new DeviceList(account);
  const now = 1000;
  const append = async () => {
    const plan = threadKey({ list, writer });
    const { thread, nonce } = plan.thread;
    for (const grant of plan.grants) {
      await store.grantWithCommit(account, thread, grant.key, grant.to, grant.author, JSON.stringify(grant), now, grant.commit);
    }
    const record = buildRecord({
      thread, epoch: 0, seq: 1, prev: genesisHash(),
      body: { item: "fixture", kind: "assistant_message", ts: now, status: "completed", data: { text: "synthetic" } },
      writer: { deviceId: writer.device, signingSeed: writer.sign.seed }, threadKey: { id: plan.key.key, key: plan.key.secret },
    });
    await store.append(thread, 0, 1, record.hash, writer.device, JSON.stringify(record.envelope), now, account);
    await sourceSql`INSERT INTO meta_usage (account, thread, rows, bytes) VALUES (${account}, ${thread}, 1, 36)`;
    const { sig, ...header } = signThreadDeleted(list, writer, thread, nonce, { epoch: 0, seq: 1, hash: b64u(record.hash) });
    const marker = { sig, ...header };
    const text = JSON.stringify(marker);
    return { thread, hash: record.hash, marker, text };
  };
  const reserve = async (thread: string, retry: number) => {
    const { blob } = sealBlob(new Uint8Array()).reference;
    const key = `managed/upload/${account}/${thread}/${blob}/${crypto.randomUUID()}`;
    await sourceSql`INSERT INTO relay_blobs (account, blob, thread, object_key, bytes, state, device, expires, cleanup_after)
      VALUES (${account}, ${blob}, ${thread}, ${key}, 36, 'ready', ${writer.device}, 1000000, ${retry})`;
    return { blob, key };
  };
  const artifact = async (value: string) => {
    const path = join(dir, crypto.randomUUID() + ".json");
    await Bun.write(path, value);
    return { path, sha256: new Bun.CryptoHasher("sha256").update(value).digest("hex") };
  };
  try {
    list.append(genesisEntry(keys, joinRequest(reader, account), 1));
    list.append(addEntry(list, deviceSigner(reader), joinRequest(writer, account), 2));
    for (const entry of list.entries) await store.devAppend(account, entry.seq, entryHash(entry), JSON.stringify(entry), now);
    const first = await append();
    const later = await append();
    const alreadyPurged = await append();
    const live = await append();
    await sourceSql`INSERT INTO meta_usage (account, thread, rows, bytes) VALUES (${account}, '', 4, 144)`;
    const before = await reserve(first.thread, 4000);
    const old = await reserve(later.thread, 3000);
    const unaffected = await reserve(live.thread, 2000);
    await store.deletions.install(account, writer.device, first.marker, first.text);

    // PostgreSQL copies the whole older database as an independent native snapshot.
    await store.close();
    await sourceSql.close();
    target = await testPostgresDatabase(testPostgresUrl!, new URL(source.url));
    restored = createPostgres(target.url);
    store = await testPostgresStore(source.url);
    const latestSql = createPostgres(source.url);
    try {
      const { blob } = sealBlob(new Uint8Array()).reference;
      const latestOnly = `managed/upload/${account}/${later.thread}/${blob}/${crypto.randomUUID()}`;
      const latestCopy = `managed/blobs/${account}/${later.thread}/${blob}/${crypto.randomUUID()}`;
      await latestSql`INSERT INTO relay_blobs (account, blob, thread, object_key, published_key, bytes, state, device, expires, cleanup_after)
        VALUES (${account}, ${blob}, ${later.thread}, ${latestOnly}, ${latestCopy}, 36, 'ready', ${writer.device}, 1000000, 5000)`;
      await store.deletions.install(account, writer.device, later.marker, later.text);
      await store.deletions.install(account, writer.device, alreadyPurged.marker, alreadyPurged.text);
      await new ThreadPurge(store.db, () => now).reconcile();
      await latestSql`UPDATE thread_purge_objects SET retry_at = 6000 WHERE object_key = ${before.key}`;
      await latestSql`UPDATE thread_purge_objects SET retry_at = 2000 WHERE object_key = ${old.key}`;
      // The new exporter can read a stopped source that has not run the new migration.
      await latestSql`DROP TABLE thread_purge_charges`;

      const urlPath = join(dir, "source-url");
      await Bun.write(urlPath, source.url);
      const exported = await Bun.spawn([process.execPath, "src/export-deletion-journal.ts"], {
        cwd: import.meta.dir + "/..", env: { ...process.env, BOSUN_ACCOUNT_DATABASE_URL_FILE: urlPath },
        stdout: "pipe", stderr: "pipe",
      });
      const [contents, stderr, exitCode] = await Promise.all([new Response(exported.stdout).text(), new Response(exported.stderr).text(), exported.exited]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      const latest = JSON.parse(contents);
      const trusted = await artifact(contents);
      expect(latest.version).toBe(2);
      expect(latest.journal).toHaveLength(3);
      expect(latest.journal[2]).toMatchObject({ state: "purged" });
      expect(latest.objects).toHaveLength(4);
      expect(contents).not.toContain("ciphertext");

      const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const options = { hostname: "127.0.0.1", dbPath: ":memory:", now: () => now };
      const recoveryCheckpointPath = join(dir, "separate-recovery-witness");
      initializeRecoveryCheckpointLedger(recoveryCheckpointPath);
      const start = (evidence: typeof trusted, port = 0) =>
        startPostgresAccount({ ...options, port, recoveryCheckpointPath }, target!.url, () => {}, evidence);
      try {
        await expect(startPostgresAccount({ ...options, port: occupied.port! }, target.url, () => {}, trusted))
          .rejects.toThrow("requires the independent recovery witness");
        const divergentWitness = join(dir, "later-recovery-witness");
        initializeRecoveryCheckpointLedger(divergentWitness);
        {
          using ledger = new Database(divergentWitness);
          ledger.query("INSERT INTO recovery_checkpoints (account, seq, generation, hash) VALUES (?, ?, ?, ?)")
            .run(account, 3, 1, new Uint8Array(32));
        }
        await expect(startPostgresAccount({ ...options, port: occupied.port!, recoveryCheckpointPath: divergentWitness },
          target.url, () => {}, trusted)).rejects.toThrow("Recovery witness disagrees");
        // Invalid evidence wins over EADDRINUSE because startup has not attempted to bind.
        await expect(start({ ...trusted, sha256: "0".repeat(64) }, occupied.port)).rejects.toThrow("trusted SHA-256");
        await expect(start({ ...trusted, path: join(dir, "missing") }, occupied.port)).rejects.toThrow();
        await expect(start(await artifact(JSON.stringify({ version: 1, journal: [] })), occupied.port))
          .rejects.toThrow("incomplete");
        await expect(start(await artifact(JSON.stringify({ ...latest, journal: [] })), occupied.port)).rejects.toThrow("behind");
        await expect(start(await artifact(JSON.stringify({
          ...latest, journal: latest.journal.map((row: object, i: number) => i === 0 ? { ...row, digest: "conflict" } : row),
        })), occupied.port)).rejects.toThrow("conflicts");
        await expect(start(await artifact(JSON.stringify({ ...latest, journal: latest.journal.slice(1) })), occupied.port))
          .rejects.toThrow("consecutive");
        await expect(start(await artifact(JSON.stringify({
          ...latest, journal: latest.journal.map((row: object, i: number) => i === 2 ? { ...row, digest: "mismatch" } : row),
        })), occupied.port)).rejects.toThrow("digest");
        await expect(start(await artifact(JSON.stringify({
          ...latest, objects: [...latest.objects, { ...latest.objects[0], thread: live.thread }],
        })), occupied.port)).rejects.toThrow("Invalid thread purge object");
        await expect(start(await artifact(JSON.stringify({
          version: 1, journal: latest.journal, objects: latest.objects,
        })), occupied.port)).rejects.toThrow("fresh deletion journal export");
        await expect(start(await artifact(JSON.stringify({
          ...latest, charges: latest.charges.filter((charge: { reservation: string }) => charge.reservation !== blob),
        })), occupied.port)).rejects.toThrow("missing trusted quota evidence");
        await expect(start(await artifact(JSON.stringify({
          ...latest, charges: [{ ...latest.charges[0], bytes: -1 }, ...latest.charges.slice(1)],
        })), occupied.port)).rejects.toThrow("Invalid thread purge quota evidence");
        await restored`ALTER TABLE thread_deletion_journal ADD CONSTRAINT restore_fixture_phase CHECK (purge_phase < 2)`;
        await expect(start(trusted, occupied.port)).rejects.toThrow("SET purge_phase = 2");
        await restored`ALTER TABLE thread_deletion_journal DROP CONSTRAINT restore_fixture_phase`;
        expect(await restored`SELECT * FROM relay_deletion_restore`).toEqual([]);
        expect(await restored`SELECT * FROM thread_purge_charges`).toEqual([]);
        expect(await restored`SELECT thread, position::int AS position, purge_phase FROM thread_deletion_journal`)
          .toEqual([{ thread: first.thread, position: 1, purge_phase: 1 }]);
        expect(await restored`SELECT count(*)::int AS count FROM records`).toEqual([{ count: 4 }]);
      } finally { await occupied.stop(); }

      const urlFile = join(dir, "restore-url");
      const tokenFile = join(dir, "dev-token");
      await Bun.write(urlFile, target.url);
      await Bun.write(tokenFile, "synthetic-token");
      const missingHash = Bun.spawnSync([process.execPath, "src/main.ts"], {
        cwd: import.meta.dir + "/..", env: {
          BOSUN_ACCOUNT_DATABASE_URL_FILE: urlFile,
          BOSUN_ACCOUNT_POSTGRES_RESTORE_JOURNAL_FILE: trusted.path,
          BOSUN_ACCOUNT_DEV_TOKEN_FILE: tokenFile,
          BOSUN_SHARED_TOKEN_RELAY: "1",
          PORT: "0",
        },
      });
      expect(missingHash.exitCode).toBe(2);
      expect(missingHash.stderr.toString()).toContain("postgres_restore_startup_failed");
      expect(missingHash.stdout.toString()).toBe("");

      accountService = await start(trusted);
      const pg = accountService.store;
      const fresh = sealBlob(new Uint8Array()).reference.blob;
      const reserveFresh = async (db: typeof pg.db, quotaBytes: number) => {
        const service = new BlobService(db, {
          quotaBytes, now: () => now, active: () => true, uploadUrl: "https://relay.test/v0/blobs/",
          objects: {
            put: async () => { throw new Error("unexpected write"); },
            copy: async () => { throw new Error("unexpected copy"); },
            delete: async () => { throw new Error("unexpected delete"); },
            download: () => { throw new Error("unexpected download"); },
          },
        });
        try {
          return await service.handle({ account, device: writer.device }, { v: 0, t: "blob_put", id: "fixture", blob: fresh, bytes: 36 });
        } finally { service.stop(); }
      };
      const chargedBytes = async (db: typeof pg.db) => {
        if (db instanceof Database) throw new Error("Expected PostgreSQL fixture");
        const [row] = await pgQuery<{ bytes: string }>(db, blobUsage, account, account, account);
        return Number(row?.bytes);
      };
      expect(await reserveFresh(pg.db, 144)).toMatchObject({ code: "quota" });
      expect(await chargedBytes(pg.db)).toBe(144);
      expect(latest.charges).toContainEqual({
        account, thread: later.thread, reservation: blob, checkpoint_frame: null, bytes: 36,
      });
      expect(await restored`SELECT thread, position::int AS position, marker, state, purge_phase
        FROM thread_deletion_journal ORDER BY position`).toEqual([
        { thread: first.thread, position: 1, marker: first.text, state: "pending", purge_phase: 2 },
        { thread: later.thread, position: 2, marker: later.text, state: "pending", purge_phase: 2 },
        { thread: alreadyPurged.thread, position: 3, marker: alreadyPurged.text, state: "purged", purge_phase: 2 },
      ]);
      expect(await restored`SELECT thread FROM records`).toEqual([{ thread: live.thread }]);
      expect(await restored`SELECT DISTINCT scope FROM grants`).toEqual([{ scope: live.thread }]);
      const usage = () => restored!`SELECT rows::int AS rows, bytes::int AS bytes FROM meta_usage WHERE thread = ''`;
      expect(await usage()).toEqual([{ rows: 1, bytes: 36 }]);
      expect(await restored`SELECT object_key, retry_at::int AS retry FROM thread_purge_objects ORDER BY retry_at, object_key`).toEqual([
        { object_key: old.key, retry: 3000 }, { object_key: latestCopy, retry: 5000 },
        { object_key: latestOnly, retry: 5000 }, { object_key: before.key, retry: 6000 },
      ]);
      expect(await restored`SELECT sum(bytes)::int AS bytes FROM relay_blobs`).toEqual([{ bytes: 108 }]);
      expect((await pg.head(later.thread, account))?.hash).toEqual(later.hash);
      await expect(pg.append(later.thread, 0, 2, later.hash, writer.device, "synthetic", now, account))
        .rejects.toMatchObject({ code: "thread_deleted" });
      await accountService.ready;
      expect((await fetch(`http://127.0.0.1:${accountService.port}/health`)).status).toBe(200);
      await expect(exportPostgresDeletionJournal(restored)).rejects.toThrow("Stop the PostgreSQL account service");
      await accountService.stop();
      accountService = undefined;

      const expectedKeys = [before.key, old.key, latestOnly, latestCopy];
      const remaining = new Set(expectedKeys);
      const deleted: string[] = [];
      let loseReply = true;
      let purgeNow = 7000;
      const objects = {
        hasLease: () => false,
        async delete(key: string) {
          deleted.push(key);
          remaining.delete(key);
          if (key === latestOnly && loseReply) {
            loseReply = false;
            throw new Error("fixture lost absence confirmation");
          }
        },
      };
      const cleanupStore = await testPostgresStore(target.url);
      try {
        await new ThreadPurge(cleanupStore.db, () => purgeNow, objects).collect();
        expect(remaining.size).toBe(0);
        expect(await chargedBytes(cleanupStore.db)).toBe(108);
        expect(await reserveFresh(cleanupStore.db, 108)).toMatchObject({ code: "quota" });
      } finally { await cleanupStore.close(); }
      expect(deleted.sort()).toEqual(expectedKeys.sort());
      const reexported = await exportPostgresDeletionJournal(restored);
      expect(reexported.charges).toContainEqual({
        account, thread: later.thread, reservation: blob, checkpoint_frame: null, bytes: 36,
      });

      accountService = await start(trusted);
      await accountService.ready;
      const retry = new ThreadPurge(accountService.store.db, () => purgeNow, objects);
      await retry.collect();
      expect(deleted.filter(key => key === latestOnly)).toHaveLength(1);
      expect(await reserveFresh(accountService.store.db, 108)).toMatchObject({ code: "quota" });
      purgeNow += 120_000;
      await retry.collect();
      await retry.collect();
      expect(deleted.filter(key => key === latestOnly)).toHaveLength(2);
      expect(await restored`SELECT DISTINCT state FROM thread_deletion_journal`).toEqual([{ state: "purged" }]);
      expect(await restored`SELECT * FROM thread_purge_objects`).toEqual([]);
      expect(await restored`SELECT blob, bytes::int AS bytes FROM relay_blobs`).toEqual([{ blob: unaffected.blob, bytes: 36 }]);
      expect(await usage()).toEqual([{ rows: 1, bytes: 36 }]);
      expect(await chargedBytes(accountService.store.db)).toBe(36);
      expect(await reserveFresh(accountService.store.db, 72)).toMatchObject({ t: "blob_put_ticket" });
    } finally { await latestSql.close(); }
  } finally {
    await accountService?.stop();
    await restored?.close();
    await store.close();
    await sourceSql.close();
    await target?.close();
    await source.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
