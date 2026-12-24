import { expect, test } from "bun:test";
import { acquirePostgresRelayLease, createPostgres } from "./postgres.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { testPostgresDatabase, testPostgresUrl } from "./test-postgres.ts";

test.skipIf(!testPostgresUrl)("relay lease reports backend loss and ignores deliberate shutdown", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const lost = Promise.withResolvers<void>();
  let closeLease: (() => Promise<void>) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    closeLease = await acquirePostgresRelayLease(database.url, lost.resolve);
    await expect(acquirePostgresRelayLease(database.url, () => {})).rejects.toThrow("already running");
    const [row] = await admin<{ terminated: boolean }[]>`SELECT pg_terminate_backend(pid, 3000) AS terminated
      FROM pg_locks WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted`;
    expect(row?.terminated).toBe(true);
    await Promise.race([lost.promise, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("The relay did not report lease loss")), 3_000);
    })]);
    await closeLease();
    let unexpected = 0;
    closeLease = await acquirePostgresRelayLease(database.url, () => { unexpected++; });
    await closeLease();
    expect(unexpected).toBe(0);
  } finally {
    clearTimeout(deadline);
    await closeLease?.();
    await admin.close();
    await database.close();
  }
});

test.skipIf(!testPostgresUrl)("the account serves only after guarded startup and a contender leaves the incumbent healthy", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const options = { hostname: "127.0.0.1", dbPath: ":memory:" };
  const leases = () => admin<{ pid: number }[]>`SELECT pid FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted`;
  const health = (port: number | undefined) => fetch(`http://127.0.0.1:${port}/health`);
  let account: Awaited<ReturnType<typeof startPostgresAccount>> | undefined;
  let contender: typeof account;
  let lost = 0;
  try {
    await admin.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(1819504042, 1)`;
      account = await startPostgresAccount(options, database.url, () => { lost++; });
      expect((await health(account.port)).status).toBe(503);
      expect((await fetch(`http://127.0.0.1:${account.port}/ws`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      })).status).toBe(503);
    });
    const incumbent = account!;
    await incumbent.ready;
    expect((await health(incumbent.port)).status).toBe(200);
    const holders = await leases();
    expect(holders).toHaveLength(1);

    await expect(startPostgresAccount({ ...options, port: incumbent.port! }, database.url, () => { lost++; }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
    contender = await startPostgresAccount(options, database.url, () => { lost++; });
    await expect(contender.ready).rejects.toThrow("already running");
    expect((await health(incumbent.port)).status).toBe(200);
    expect(await leases()).toEqual(holders);
    expect(lost).toBe(0);

    await incumbent.stop();
    expect(await leases()).toEqual([]);
  } finally {
    await contender?.stop();
    await account?.stop();
    await admin.close();
    await database.close();
  }
});

test.skipIf(!testPostgresUrl)("failed initialization releases the startup guard without promoting it", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    await expect(acquirePostgresRelayLease(database.url, () => {}, async () => {
      await expect(acquirePostgresRelayLease(database.url, () => {})).rejects.toThrow("already running");
      throw new Error("fixture initialization failed");
    })).rejects.toThrow("fixture initialization failed");

    const close = await acquirePostgresRelayLease(database.url, () => {});
    await close();
  } finally {
    await database.close();
  }
});
