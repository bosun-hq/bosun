import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquirePostgresRelayLease,
  createPostgres,
  DIRECT_POSTGRES_POOL_MAX,
  MAX_POSTGRES_POOL_MAX,
  MIN_POSTGRES_POOL_MAX,
  parsePostgresPoolMax,
  parsePostgresPoolMode,
  postgresClientConfig,
  resolvePostgresPoolMax,
  TRANSACTION_POSTGRES_POOL_MAX,
} from "./postgres.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { testPostgresDatabase, testPostgresUrl } from "./test-postgres.ts";

const testPostgresPoolerUrl = Bun.env.BOSUN_TEST_POSTGRES_POOLER_URL;

test("parsePostgresPoolMode defaults to direct and fails closed on unknown values", () => {
  expect(parsePostgresPoolMode(undefined)).toBe("direct");
  expect(parsePostgresPoolMode("")).toBe("direct");
  expect(parsePostgresPoolMode("   ")).toBe("direct");
  expect(parsePostgresPoolMode("direct")).toBe("direct");
  expect(parsePostgresPoolMode(" direct ")).toBe("direct");
  expect(parsePostgresPoolMode("transaction")).toBe("transaction");
  expect(parsePostgresPoolMode(" transaction ")).toBe("transaction");

  for (const invalid of ["session", "pooled", "pgbouncer", "DIRECT", "TRANSACTION", "1", "true", "statement"]) {
    expect(() => parsePostgresPoolMode(invalid)).toThrow("BOSUN_API_PG_POOL_MODE must be direct or transaction");
  }
});

test("postgresClientConfig preserves direct defaults and bounds transaction pool settings", () => {
  const url = "postgres://bosun:secret@127.0.0.1:5432/bosun";
  expect(postgresClientConfig(url)).toEqual({
    url,
    adapter: "postgres",
    max: DIRECT_POSTGRES_POOL_MAX,
    idleTimeout: 30,
    connectionTimeout: 10,
  });
  expect(postgresClientConfig(url, { poolMode: "direct" })).toEqual({
    url,
    adapter: "postgres",
    max: 10,
    idleTimeout: 30,
    connectionTimeout: 10,
  });
  expect(postgresClientConfig(url, { poolMode: "transaction" })).toEqual({
    url,
    adapter: "postgres",
    max: TRANSACTION_POSTGRES_POOL_MAX,
    idleTimeout: 30,
    connectionTimeout: 10,
    prepare: false,
  });
  expect(postgresClientConfig(url, { poolMode: "transaction", max: 4 })).toEqual({
    url,
    adapter: "postgres",
    max: 4,
    idleTimeout: 30,
    connectionTimeout: 10,
    prepare: false,
  });

  expect(parsePostgresPoolMax(undefined, "direct")).toBe(DIRECT_POSTGRES_POOL_MAX);
  expect(parsePostgresPoolMax("", "transaction")).toBe(TRANSACTION_POSTGRES_POOL_MAX);
  expect(parsePostgresPoolMax(" 8 ", "transaction")).toBe(8);
  expect(resolvePostgresPoolMax("transaction", MIN_POSTGRES_POOL_MAX)).toBe(MIN_POSTGRES_POOL_MAX);
  expect(resolvePostgresPoolMax("transaction", MAX_POSTGRES_POOL_MAX)).toBe(MAX_POSTGRES_POOL_MAX);

  for (const badMax of [0, -1, 1.5, Number.NaN, MAX_POSTGRES_POOL_MAX + 1]) {
    expect(() => resolvePostgresPoolMax("transaction", badMax)).toThrow("PostgreSQL pool max");
    expect(() => postgresClientConfig(url, { poolMode: "transaction", max: badMax })).toThrow("PostgreSQL pool max");
  }
  for (const badRaw of ["0", "-5", "21", "10.5", "abc", "1e2"]) {
    expect(() => parsePostgresPoolMax(badRaw, "transaction")).toThrow("BOSUN_API_PG_POOL_MAX");
  }
  expect(() => postgresClientConfig(url, { poolMode: "session" as never })).toThrow("BOSUN_API_PG_POOL_MODE");
});

test("acquirePostgresRelayLease rejects invalid pool mode or heartbeat options before connecting", async () => {
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "session" as never,
  })).rejects.toThrow("BOSUN_API_PG_POOL_MODE");
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "transaction",
    heartbeatIntervalMs: 10,
  })).rejects.toThrow("heartbeatIntervalMs");
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "transaction",
    heartbeatTimeoutMs: 0,
  })).rejects.toThrow("heartbeatTimeoutMs");
});

test("main.ts fails closed on invalid BOSUN_API_PG_POOL_MODE or BOSUN_API_PG_POOL_MAX", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-pg-mode-env-"));
  const tokenFile = join(dir, "dev-token");
  try {
    await Bun.write(tokenFile, "synthetic-token");
    const badMode = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_PG_POOL_MODE: "session",
        PORT: "0",
      },
    });
    expect(badMode.exitCode).not.toBe(0);
    expect(badMode.stderr.toString()).toContain("BOSUN_API_PG_POOL_MODE must be direct or transaction");

    const badMax = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_PG_POOL_MODE: "transaction",
        BOSUN_API_PG_POOL_MAX: "99",
        PORT: "0",
      },
    });
    expect(badMax.exitCode).not.toBe(0);
    expect(badMax.stderr.toString()).toContain("BOSUN_API_PG_POOL_MAX");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test.skipIf(!testPostgresUrl)("transaction pool mode holds only a transaction-scoped read-only lease with no snapshot or session lock and excludes direct mode", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const lost = Promise.withResolvers<void>();
  let closeLease: (() => Promise<void>) | undefined;
  let closeDirect: (() => Promise<void>) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const advisoryLocks = () => admin<{ pid: number; virtualtransaction: string }[]>`
    SELECT pid, virtualtransaction FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
  `;
  try {
    closeLease = await acquirePostgresRelayLease(database.url, lost.resolve, undefined, {
      poolMode: "transaction",
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 1_000,
    });

    const locks = await advisoryLocks();
    expect(locks).toHaveLength(1);
    // Transaction-scoped advisory locks have non-zero local xid (never '%/0' session locks).
    expect(locks[0]!.virtualtransaction.endsWith("/0")).toBe(false);

    // Advance transaction IDs on another connection and wait for multiple heartbeats,
    // verifying the dedicated lease transaction holds neither an XID nor a pinned snapshot.
    await admin`CREATE TABLE _lease_probe (id int)`;
    await admin`INSERT INTO _lease_probe VALUES (1)`;
    await Bun.sleep(260);
    const [activity] = await admin<{ state: string; backend_xid: string | null; backend_xmin: string | null }[]>`
      SELECT state, backend_xid::text, backend_xmin::text FROM pg_stat_activity WHERE pid = ${locks[0]!.pid}
    `;
    expect(activity).toEqual({
      state: "idle in transaction",
      backend_xid: null,
      backend_xmin: null,
    });

    // Mutual exclusion against another transaction-mode instance, a direct-mode instance, and deletion export.
    await expect(acquirePostgresRelayLease(database.url, () => {}, undefined, { poolMode: "transaction" }))
      .rejects.toThrow("already running");
    await expect(acquirePostgresRelayLease(database.url, () => {}, undefined, { poolMode: "direct" }))
      .rejects.toThrow("already running");
    await expect(exportPostgresDeletionJournal(admin)).rejects.toThrow("Stop the PostgreSQL account service");

    // Backend termination fails closed and reports lease loss promptly.
    const [row] = await admin<{ terminated: boolean }[]>`
      SELECT pg_terminate_backend(${locks[0]!.pid}, 3000) AS terminated
    `;
    expect(row?.terminated).toBe(true);
    await Promise.race([lost.promise, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Transaction-mode relay did not report lease loss")), 3_000);
    })]);
    await closeLease();
    closeLease = undefined;
    expect(await advisoryLocks()).toEqual([]);

    // Reverse mutual exclusion: direct incumbent excludes transaction-mode contender, then hands off cleanly.
    let directUnexpected = 0;
    closeDirect = await acquirePostgresRelayLease(database.url, () => { directUnexpected++; }, undefined, {
      poolMode: "direct",
    });
    const directLocks = await advisoryLocks();
    expect(directLocks).toHaveLength(1);
    expect(directLocks[0]!.virtualtransaction.endsWith("/0")).toBe(true);
    await expect(acquirePostgresRelayLease(database.url, () => {}, undefined, { poolMode: "transaction" }))
      .rejects.toThrow("already running");
    await closeDirect();
    closeDirect = undefined;
    expect(directUnexpected).toBe(0);

    // Deliberate transaction-mode shutdown releases immediately without triggering onLost.
    let txUnexpected = 0;
    closeLease = await acquirePostgresRelayLease(database.url, () => { txUnexpected++; }, undefined, {
      poolMode: "transaction",
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 1_000,
    });
    await closeLease();
    closeLease = undefined;
    expect(txUnexpected).toBe(0);
    expect(await advisoryLocks()).toEqual([]);
  } finally {
    clearTimeout(deadline);
    await closeLease?.();
    await closeDirect?.();
    await admin.close();
    await database.close();
  }
});

test.skipIf(!testPostgresUrl)("transaction pool mode runs migrations in a short transaction fenced by leadership and excludes contenders", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const options = { hostname: "127.0.0.1", dbPath: ":memory:" };
  const leases = () => admin<{ pid: number; virtualtransaction: string }[]>`
    SELECT pid, virtualtransaction FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
  `;
  const health = (port: number | undefined) => fetch(`http://127.0.0.1:${port}/health`);
  let account: Awaited<ReturnType<typeof startPostgresAccount>> | undefined;
  let txContender: typeof account;
  let directContender: typeof account;
  let lost = 0;
  try {
    await admin.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(1819504042, 1)`;
      account = await startPostgresAccount(options, database.url, () => { lost++; }, undefined, {
        poolMode: "transaction",
        poolMax: 4,
        leaseHeartbeatIntervalMs: 100,
        leaseHeartbeatTimeoutMs: 1_000,
      });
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
    expect(holders[0]!.virtualtransaction.endsWith("/0")).toBe(false);

    const [migrations] = await admin<{ count: number }[]>`SELECT count(*)::int AS count FROM bosun_relay_migrations`;
    expect(migrations!.count).toBeGreaterThan(0);

    const [activity] = await admin<{ backend_xid: string | null; backend_xmin: string | null }[]>`
      SELECT backend_xid::text, backend_xmin::text FROM pg_stat_activity WHERE pid = ${holders[0]!.pid}
    `;
    expect(activity).toEqual({ backend_xid: null, backend_xmin: null });

    txContender = await startPostgresAccount(options, database.url, () => { lost++; }, undefined, {
      poolMode: "transaction",
    });
    await expect(txContender.ready).rejects.toThrow("already running");
    directContender = await startPostgresAccount(options, database.url, () => { lost++; }, undefined, {
      poolMode: "direct",
    });
    await expect(directContender.ready).rejects.toThrow("already running");
    expect((await health(incumbent.port)).status).toBe(200);
    expect(await leases()).toEqual(holders);
    expect(lost).toBe(0);

    await incumbent.stop();
    expect(await leases()).toEqual([]);
  } finally {
    await directContender?.stop();
    await txContender?.stop();
    await account?.stop();
    await admin.close();
    await database.close();
  }
});

test.skipIf(!testPostgresUrl)("transaction pool mode rolls back startup writes on error or mid-startup lease loss", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  try {
    await admin`CREATE TABLE _init_rollback_probe (tag text PRIMARY KEY)`;

    let unexpectedLoss = 0;
    await expect(acquirePostgresRelayLease(database.url, () => { unexpectedLoss++; }, async tx => {
      await tx`INSERT INTO _init_rollback_probe VALUES ('failed-init')`;
      await expect(acquirePostgresRelayLease(database.url, () => {}, undefined, { poolMode: "transaction" }))
        .rejects.toThrow("already running");
      throw new Error("fixture initialization failed");
    }, { poolMode: "transaction" })).rejects.toThrow("fixture initialization failed");
    expect(unexpectedLoss).toBe(0);
    expect(await admin`SELECT tag FROM _init_rollback_probe`).toEqual([]);

    // Losing the leadership backend during initialization rolls back initTx and reports lease loss.
    let reportedLoss = 0;
    await expect(acquirePostgresRelayLease(database.url, () => { reportedLoss++; }, async tx => {
      await tx`INSERT INTO _init_rollback_probe VALUES ('lost-lease-init')`;
      const [row] = await admin<{ terminated: boolean }[]>`
        SELECT pg_terminate_backend(pid, 3000) AS terminated FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
      `;
      expect(row?.terminated).toBe(true);
    }, { poolMode: "transaction", heartbeatTimeoutMs: 1_000 })).rejects.toThrow("lost");
    expect(reportedLoss).toBe(1);
    expect(await admin`SELECT tag FROM _init_rollback_probe`).toEqual([]);

    // Clean takeover succeeds immediately after both failure modes.
    const close = await acquirePostgresRelayLease(database.url, () => {}, async tx => {
      await tx`INSERT INTO _init_rollback_probe VALUES ('committed-init')`;
    }, { poolMode: "transaction" });
    try {
      expect(await admin`SELECT tag FROM _init_rollback_probe`).toEqual([{ tag: "committed-init" }]);
    } finally {
      await close();
    }
  } finally {
    await admin.close();
    await database.close();
  }
});

test.skipIf(!testPostgresUrl || !testPostgresPoolerUrl)("transaction pool mode runs end-to-end through a real transaction pooler", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const dbName = new URL(database.url).pathname;
  const pooled = new URL(testPostgresPoolerUrl!);
  pooled.pathname = dbName;
  const pooledUrl = pooled.href;
  const options = { hostname: "127.0.0.1", dbPath: ":memory:" };
  const leases = () => admin<{ pid: number; virtualtransaction: string }[]>`
    SELECT pid, virtualtransaction FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
  `;
  const lost = Promise.withResolvers<void>();
  let account: Awaited<ReturnType<typeof startPostgresAccount>> | undefined;
  let contender: typeof account;
  let directContender: typeof account;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    account = await startPostgresAccount(options, pooledUrl, lost.resolve, undefined, {
      poolMode: "transaction",
      poolMax: 4,
      leaseHeartbeatIntervalMs: 100,
      leaseHeartbeatTimeoutMs: 1_000,
    });
    await account.ready;
    expect((await fetch(`http://127.0.0.1:${account.port}/health`)).status).toBe(200);

    // Verify migrations committed and PgStore queries work across pooled transactions with prepare: false.
    const [migrations] = await admin<{ count: number }[]>`SELECT count(*)::int AS count FROM bosun_relay_migrations`;
    expect(migrations!.count).toBeGreaterThan(0);
    await account.store.setLastSeen("acct-pooler-probe", "dev-1", 12345);
    await account.store.setLastSeen("acct-pooler-probe", "dev-1", 12346);

    await Bun.sleep(250);
    const holders = await leases();
    expect(holders).toHaveLength(1);
    expect(holders[0]!.virtualtransaction.endsWith("/0")).toBe(false);
    const [activity] = await admin<{ backend_xid: string | null; backend_xmin: string | null }[]>`
      SELECT backend_xid::text, backend_xmin::text FROM pg_stat_activity WHERE pid = ${holders[0]!.pid}
    `;
    expect(activity).toEqual({ backend_xid: null, backend_xmin: null });

    // Contenders through both the transaction pooler and direct PostgreSQL are rejected.
    contender = await startPostgresAccount(options, pooledUrl, () => {}, undefined, { poolMode: "transaction" });
    await expect(contender.ready).rejects.toThrow("already running");
    directContender = await startPostgresAccount(options, database.url, () => {}, undefined, { poolMode: "direct" });
    await expect(directContender.ready).rejects.toThrow("already running");

    // Terminating the backend behind the pooler fails closed and invokes onLeaseLost promptly.
    const [terminated] = await admin<{ terminated: boolean }[]>`
      SELECT pg_terminate_backend(${holders[0]!.pid}, 3000) AS terminated
    `;
    expect(terminated?.terminated).toBe(true);
    await Promise.race([lost.promise, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Pooled relay did not report lease loss")), 3_000);
    })]);

    await account.stop();
    account = undefined;
    expect(await leases()).toEqual([]);
  } finally {
    clearTimeout(deadline);
    await directContender?.stop();
    await contender?.stop();
    await account?.stop();
    await admin.close();
    await database.close();
  }
});
