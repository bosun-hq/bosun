import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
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
  PostgresLeaseConfigError,
  PostgresLeaseHeldError,
  resolvePostgresLeaseMode,
  resolvePostgresPoolMax,
  TRANSACTION_POSTGRES_POOL_MAX,
} from "./postgres.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { initializeRecoveryCheckpointLedger } from "./recovery-checkpoints.ts";
import { testPostgresDatabase, testPostgresUrl } from "./test-postgres.ts";

const testPostgresPoolerUrl = Bun.env.BOSUN_TEST_POSTGRES_POOLER_URL;
const testPgBouncerAdminUrl = Bun.env.BOSUN_TEST_PGBOUNCER_ADMIN_URL;

/** Sends one simple-protocol SQL command to PgBouncer's admin console (which rejects extended protocol). */
async function runPgBouncerAdminCommand(adminUrl: string, query: string, timeoutMs = 5_000): Promise<void> {
  const parsed = new URL(adminUrl);
  const user = decodeURIComponent(parsed.username || "postgres");
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "") || "pgbouncer");
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || 5432);

  await new Promise<void>((resolve, reject) => {
    const socket = connect(port, host);
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let sentQuery = false;
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => done(new Error(`PgBouncer admin command timed out after ${timeoutMs}ms: ${query}`)), timeoutMs);

    const startupPayload = Buffer.from(`user\0${user}\0database\0${database}\0\0`, "utf8");
    const startup = Buffer.alloc(8 + startupPayload.length);
    startup.writeInt32BE(startup.length, 0);
    startup.writeInt32BE(196608, 4); // protocol 3.0
    startupPayload.copy(startup, 8);

    socket.on("connect", () => socket.write(startup));
    socket.on("error", err => done(err instanceof Error ? err : new Error(String(err))));
    socket.on("close", () => done(new Error("PgBouncer admin connection closed unexpectedly")));
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      while (buffer.length >= 5) {
        const type = String.fromCharCode(buffer[0]!);
        const len = buffer.readInt32BE(1);
        if (buffer.length < 1 + len) break;
        const body = buffer.subarray(5, 1 + len);
        buffer = buffer.subarray(1 + len);
        if (type === "E") {
          done(new Error(`PgBouncer admin error: ${body.toString("utf8")}`));
          return;
        }
        if (type === "Z") {
          if (!sentQuery) {
            sentQuery = true;
            const q = Buffer.from(`${query}\0`, "utf8");
            const msg = Buffer.alloc(5 + q.length);
            msg[0] = "Q".charCodeAt(0);
            msg.writeInt32BE(4 + q.length, 1);
            q.copy(msg, 5);
            socket.write(msg);
          } else {
            socket.write(Buffer.from(["X".charCodeAt(0), 0, 0, 0, 4]));
            done();
            return;
          }
        }
      }
    });
  });
}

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

test("resolvePostgresLeaseMode selects direct when leaseUrl is provided and rejects empty leaseUrl", () => {
  expect(resolvePostgresLeaseMode("direct")).toBe("direct");
  expect(resolvePostgresLeaseMode("transaction")).toBe("transaction");
  expect(resolvePostgresLeaseMode("transaction", "postgres://127.0.0.1:5432/bosun")).toBe("direct");
  expect(resolvePostgresLeaseMode("direct", "postgres://127.0.0.1:5432/bosun")).toBe("direct");

  for (const bad of ["", "   "]) {
    let caught: unknown;
    try {
      resolvePostgresLeaseMode("transaction", bad);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresLeaseConfigError);
    expect((caught as PostgresLeaseConfigError).code).toBe("lease_url_invalid");
  }
});

test("acquirePostgresRelayLease rejects invalid pool mode, empty leaseUrl, or heartbeat options before connecting", async () => {
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "session" as never,
  })).rejects.toThrow("BOSUN_API_PG_POOL_MODE");
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "transaction",
    leaseUrl: "   ",
  })).rejects.toBeInstanceOf(PostgresLeaseConfigError);
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "transaction",
    heartbeatIntervalMs: 10,
  })).rejects.toThrow("heartbeatIntervalMs");
  await expect(acquirePostgresRelayLease("postgres://127.0.0.1:1/unused", () => {}, undefined, {
    poolMode: "transaction",
    heartbeatTimeoutMs: 0,
  })).rejects.toThrow("heartbeatTimeoutMs");
});

test("main.ts fails closed on invalid BOSUN_API_PG_POOL_MODE, BOSUN_API_PG_POOL_MAX, or BOSUN_API_PG_LEASE_URL_FILE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-pg-mode-env-"));
  const tokenFile = join(dir, "dev-token");
  const leaseFileA = join(dir, "lease-a");
  const leaseFileB = join(dir, "lease-b");
  try {
    await Bun.write(tokenFile, "synthetic-token");
    await Bun.write(leaseFileA, "postgres://127.0.0.1:5432/bosun");
    await Bun.write(leaseFileB, "postgres://127.0.0.1:5432/other");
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

    const leaseWithoutDb = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_PG_LEASE_URL_FILE: leaseFileA,
        PORT: "0",
      },
    });
    expect(leaseWithoutDb.exitCode).not.toBe(0);
    expect(leaseWithoutDb.stderr.toString()).toContain("BOSUN_API_PG_LEASE_URL_FILE");

    const conflictingLease = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_PG_LEASE_URL_FILE: leaseFileA,
        BOSUN_ACCOUNT_PG_LEASE_URL_FILE: leaseFileB,
        PORT: "0",
      },
    });
    expect(conflictingLease.exitCode).not.toBe(0);
    expect(conflictingLease.stderr.toString()).toContain("Conflicting settings for BOSUN_API_PG_LEASE_URL_FILE");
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

test.skipIf(!testPostgresUrl)("dedicated direct lease rejects a different database without leaking probe locks", async () => {
  const dbA = await testPostgresDatabase(testPostgresUrl!);
  const dbB = await testPostgresDatabase(testPostgresUrl!);
  const adminA = createPostgres(dbA.url);
  const adminB = createPostgres(dbB.url);
  let unexpectedLoss = 0;
  try {
    let caught: unknown;
    try {
      await acquirePostgresRelayLease(dbA.url, () => { unexpectedLoss++; }, undefined, {
        poolMode: "transaction",
        leaseUrl: dbB.url,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresLeaseConfigError);
    expect((caught as PostgresLeaseConfigError).code).toBe("lease_database_mismatch");
    expect(unexpectedLoss).toBe(0);

    for (const admin of [adminA, adminB]) {
      const leaked = await admin`
        SELECT pid, classid, objid FROM pg_locks
        WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `;
      expect(leaked).toEqual([]);
    }
  } finally {
    await adminA.close();
    await adminB.close();
    await dbA.close();
    await dbB.close();
  }
});

test.skipIf(!testPostgresUrl)("dedicated direct lease preserves shared replicas, exclusivity, lock loss, rollback, and non-superuser compatibility", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const dbName = new URL(database.url).pathname.slice(1);
  const roleName = `bosun_lease_role_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const rolePassword = crypto.randomUUID().replaceAll("-", "");
  const leases = () => admin<{ pid: number; mode: string; virtualtransaction: string }[]>`
    SELECT pid, mode, virtualtransaction FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
  `;
  const idleInTx = () => admin<{ pid: number; state: string }[]>`
    SELECT pid, state FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'
  `;
  let closeA: (() => Promise<void>) | undefined;
  let closeB: (() => Promise<void>) | undefined;
  let closeTxFallback: (() => Promise<void>) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // Verify with a least-privilege non-superuser role (matching production deployments).
    await admin.unsafe(`CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${rolePassword}'`);
    await admin.unsafe(`ALTER DATABASE "${dbName}" OWNER TO "${roleName}"`);
    await admin.unsafe(`ALTER SCHEMA public OWNER TO "${roleName}"`);
    const roleUrl = new URL(database.url);
    roleUrl.username = roleName;
    roleUrl.password = rolePassword;

    // 1. Multi-replica shared direct leases coexist with zero idle-in-transaction backends
    // and exclude exclusive holders (direct, transaction fallback, export).
    let unexpectedA = 0;
    let unexpectedB = 0;
    closeA = await acquirePostgresRelayLease(roleUrl.href, () => { unexpectedA++; }, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: true,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 1_000,
    });
    closeB = await acquirePostgresRelayLease(roleUrl.href, () => { unexpectedB++; }, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: true,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 1_000,
    });
    await Bun.sleep(250);
    const sharedLocks = await leases();
    expect(sharedLocks).toHaveLength(2);
    expect(sharedLocks.every(row => row.mode === "ShareLock" && row.virtualtransaction.endsWith("/0"))).toBe(true);
    expect(await idleInTx()).toEqual([]);

    await expect(acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: false,
    })).rejects.toBeInstanceOf(PostgresLeaseHeldError);
    await expect(acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "transaction",
      shared: false,
    })).rejects.toBeInstanceOf(PostgresLeaseHeldError);
    await expect(acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "direct",
      shared: false,
    })).rejects.toBeInstanceOf(PostgresLeaseHeldError);
    await expect(exportPostgresDeletionJournal(admin)).rejects.toThrow("Stop the PostgreSQL account service");

    // Terminating one shared replica's direct backend reports lease loss only on that replica.
    const lostA = Promise.withResolvers<void>();
    await closeA();
    closeA = undefined;
    expect(unexpectedA).toBe(0);
    // pg_locks has no order, so B's backend is the one that is left while A is away.
    const [leaseB] = await leases();
    closeA = await acquirePostgresRelayLease(roleUrl.href, lostA.resolve, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: true,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 1_000,
    });
    const afterRejoin = await leases();
    expect(afterRejoin).toHaveLength(2);
    const victimPid = afterRejoin.find(row => row.pid !== leaseB!.pid)!.pid;
    await admin`SELECT pg_terminate_backend(${victimPid}, 3000)`;
    await Promise.race([lostA.promise, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Direct-lease replica did not report backend loss")), 3_000);
    })]);
    clearTimeout(deadline);
    deadline = undefined;
    await closeA();
    closeA = undefined;
    expect(unexpectedB).toBe(0);
    expect(await leases()).toHaveLength(1);
    await closeB();
    closeB = undefined;
    expect(await leases()).toEqual([]);

    // 2. Exclusive transaction-mode fallback (e.g. older v0.1.16) excludes direct-lease shared and exclusive contenders.
    closeTxFallback = await acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "transaction",
      shared: false,
    });
    await expect(acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: true,
    })).rejects.toBeInstanceOf(PostgresLeaseHeldError);
    await expect(acquirePostgresRelayLease(roleUrl.href, () => {}, undefined, {
      poolMode: "transaction",
      leaseUrl: roleUrl.href,
      shared: false,
    })).rejects.toBeInstanceOf(PostgresLeaseHeldError);
    await closeTxFallback();
    closeTxFallback = undefined;

    // 3. Mid-startup backend termination rolls back startup writes atomically and reports loss.
    await admin.unsafe(`CREATE TABLE _direct_lease_rollback (tag text PRIMARY KEY)`);
    await admin.unsafe(`ALTER TABLE _direct_lease_rollback OWNER TO "${roleName}"`);
    let reportedLoss = 0;
    await expect(acquirePostgresRelayLease(roleUrl.href, () => { reportedLoss++; }, async tx => {
      await tx`INSERT INTO _direct_lease_rollback VALUES ('lost-mid-startup')`;
      const [row] = await admin<{ terminated: boolean }[]>`
        SELECT pg_terminate_backend(pid, 3000) AS terminated FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
      `;
      expect(row?.terminated).toBe(true);
    }, { poolMode: "transaction", leaseUrl: roleUrl.href })).rejects.toThrow();
    expect(reportedLoss).toBe(1);
    expect(await admin`SELECT tag FROM _direct_lease_rollback`).toEqual([]);
  } finally {
    clearTimeout(deadline);
    await closeA?.();
    await closeB?.();
    await closeTxFallback?.();
    await admin.close();
    await database.close();
    const superAdmin = createPostgres(testPostgresUrl!);
    try {
      await superAdmin.unsafe(`DROP ROLE IF EXISTS "${roleName}"`);
    } finally {
      await superAdmin.close();
    }
  }
});

test.skipIf(!testPostgresUrl || !testPostgresPoolerUrl)("dedicated direct lease runs business traffic through a real transaction pooler without idle-in-transaction or pooler lease misconfiguration", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const dbName = new URL(database.url).pathname.slice(1);
  const pooled = new URL(testPostgresPoolerUrl!);
  pooled.pathname = `/${dbName}`;
  const pooledUrl = pooled.href;
  const options = { hostname: "127.0.0.1", dbPath: ":memory:" };
  const leases = () => admin<{ pid: number; virtualtransaction: string; mode: string }[]>`
    SELECT pid, virtualtransaction, mode FROM pg_locks
    WHERE locktype = 'advisory' AND classid = 1819504042 AND objid = 2 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND granted
  `;
  const lost = Promise.withResolvers<void>();
  let account: Awaited<ReturnType<typeof startPostgresAccount>> | undefined;
  let contender: typeof account;
  let txFallbackContender: typeof account;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const dir = mkdtempSync(join(tmpdir(), "bosun-pg-direct-lease-"));
  try {
    // 1. Warm the transaction pooler with multiple idle backends, then prove pointing leaseUrl
    // at PgBouncer transaction mode fails closed with lease_not_direct and leaks zero locks.
    const warmPool = createPostgres(pooledUrl, { poolMode: "transaction", max: 4 });
    try {
      await Promise.all(Array.from({ length: 4 }, () => warmPool.begin(async tx => {
        await tx`SELECT pg_sleep(0.03)`;
      })));
    } finally {
      await warmPool.close();
    }
    let poolerErr: unknown;
    try {
      await acquirePostgresRelayLease(pooledUrl, () => {}, undefined, {
        poolMode: "transaction",
        leaseUrl: pooledUrl,
      });
    } catch (error) {
      poolerErr = error;
    }
    expect(poolerErr).toBeInstanceOf(PostgresLeaseConfigError);
    expect((poolerErr as PostgresLeaseConfigError).code).toBe("lease_not_direct");
    expect(await admin`
      SELECT pid FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `).toEqual([]);

    // 2. Enforce a strict idle_in_transaction_session_timeout on this database to verify
    // the direct lease never holds an open transaction after startup.
    await admin.unsafe(`ALTER DATABASE "${dbName}" SET idle_in_transaction_session_timeout = '200ms'`);

    account = await startPostgresAccount(options, pooledUrl, lost.resolve, undefined, {
      poolMode: "transaction",
      poolMax: 4,
      leaseUrl: database.url,
      leaseHeartbeatIntervalMs: 100,
      leaseHeartbeatTimeoutMs: 1_000,
    });
    await account.ready;
    expect((await fetch(`http://127.0.0.1:${account.port}/health`)).status).toBe(200);

    // Business queries flow through PgBouncer transaction pool while direct lease stays idle.
    await account.store.setLastSeen("acct-direct-lease", "dev-1", 1001);
    await account.store.setLastSeen("acct-direct-lease", "dev-1", 1002);
    await Bun.sleep(450);

    const holders = await leases();
    expect(holders).toHaveLength(1);
    expect(holders[0]!.virtualtransaction.endsWith("/0")).toBe(true);
    expect(holders[0]!.mode).toBe("ExclusiveLock");

    const [leaseActivity] = await admin<{ state: string; backend_xid: string | null; backend_xmin: string | null }[]>`
      SELECT state, backend_xid::text, backend_xmin::text FROM pg_stat_activity WHERE pid = ${holders[0]!.pid}
    `;
    expect(leaseActivity).toEqual({ state: "idle", backend_xid: null, backend_xmin: null });

    const idleInTx = await admin<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'
    `;
    expect(idleInTx).toEqual([]);

    // If PgBouncer admin console is configured, prove PAUSE completes promptly and RESUME
    // restores pooled queries without losing the direct lease.
    if (testPgBouncerAdminUrl) {
      await runPgBouncerAdminCommand(testPgBouncerAdminUrl, `PAUSE ${dbName}`, 2_000);
      try {
        await Bun.sleep(300);
        expect(await leases()).toEqual(holders);
      } finally {
        await runPgBouncerAdminCommand(testPgBouncerAdminUrl, `RESUME ${dbName}`, 2_000);
      }
      await account.store.setLastSeen("acct-direct-lease", "dev-1", 1003);
    }

    // Mutual exclusion across both direct-lease and legacy transaction-fallback contenders.
    contender = await startPostgresAccount(options, pooledUrl, () => {}, undefined, {
      poolMode: "transaction",
      leaseUrl: database.url,
    });
    await expect(contender.ready).rejects.toThrow("already running");
    txFallbackContender = await startPostgresAccount(options, pooledUrl, () => {}, undefined, {
      poolMode: "transaction",
    });
    await expect(txFallbackContender.ready).rejects.toThrow("already running");
    await expect(exportPostgresDeletionJournal(admin)).rejects.toThrow("Stop the PostgreSQL account service");

    // Terminating the direct lease backend reports loss promptly.
    const [terminated] = await admin<{ terminated: boolean }[]>`
      SELECT pg_terminate_backend(${holders[0]!.pid}, 3000) AS terminated
    `;
    expect(terminated?.terminated).toBe(true);
    await Promise.race([lost.promise, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Direct-lease account did not report lease loss")), 3_000);
    })]);
    await account.stop();
    account = undefined;
    expect(await leases()).toEqual([]);

    // 3. End-to-end main.ts CLI verification: misconfigured pooler leaseUrl fails closed without leaking URLs,
    // and valid direct leaseUrl logs pgLeaseMode="direct" without the transaction fallback warning.
    const tokenFile = join(dir, "dev-token");
    const dbUrlFile = join(dir, "db-url");
    const badLeaseFile = join(dir, "bad-lease-url");
    const goodLeaseFile = join(dir, "good-lease-url");
    await Bun.write(tokenFile, "synthetic-token");
    await Bun.write(dbUrlFile, pooledUrl);
    await Bun.write(badLeaseFile, pooledUrl);
    await Bun.write(goodLeaseFile, database.url);

    const badMain = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_DATABASE_URL_FILE: dbUrlFile,
        BOSUN_API_PG_POOL_MODE: "transaction",
        BOSUN_API_PG_LEASE_URL_FILE: badLeaseFile,
        PORT: "0",
      },
    });
    expect(badMain.exitCode).toBe(2);
    const badStderr = badMain.stderr.toString();
    expect(badStderr).toContain("postgres_startup_failed");
    expect(badStderr).toContain("lease_not_direct");
    expect(badStderr).not.toContain(pooledUrl);

    const goodMain = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_DATABASE_URL_FILE: dbUrlFile,
        BOSUN_API_PG_POOL_MODE: "transaction",
        BOSUN_API_PG_LEASE_URL_FILE: goodLeaseFile,
        PORT: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let goodStdout = "";
    let goodStderr = "";
    const readOut = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of goodMain.stdout) goodStdout += decoder.decode(chunk, { stream: true });
    })();
    const readErr = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of goodMain.stderr) goodStderr += decoder.decode(chunk, { stream: true });
    })();
    try {
      const waitStart = performance.now();
      while (!goodStdout.includes('"ev":"listening"')) {
        if (goodMain.exitCode !== null) throw new Error(`main.ts exited early (${goodMain.exitCode}): ${goodStderr}`);
        if (performance.now() - waitStart > 10_000) throw new Error(`main.ts did not listen: ${goodStdout} ${goodStderr}`);
        await Bun.sleep(25);
      }
      expect(goodStdout).toContain('"pgLeaseMode":"direct"');
      expect(goodStderr).not.toContain("postgres_lease_transaction_fallback");
    } finally {
      goodMain.kill("SIGTERM");
      expect(await goodMain.exited).toBe(0);
      await Promise.all([readOut, readErr]);
    }

    // Legacy transaction fallback (no BOSUN_API_PG_LEASE_URL_FILE) remains compatible and logs a warning.
    await admin.unsafe(`ALTER DATABASE "${dbName}" RESET idle_in_transaction_session_timeout`);
    const fallbackMain = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_DATABASE_URL_FILE: dbUrlFile,
        BOSUN_API_PG_POOL_MODE: "transaction",
        PORT: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let fallbackStdout = "";
    let fallbackStderr = "";
    const readFallbackOut = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of fallbackMain.stdout) fallbackStdout += decoder.decode(chunk, { stream: true });
    })();
    const readFallbackErr = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of fallbackMain.stderr) fallbackStderr += decoder.decode(chunk, { stream: true });
    })();
    try {
      const waitStart = performance.now();
      while (!fallbackStdout.includes('"ev":"listening"')) {
        if (fallbackMain.exitCode !== null) throw new Error(`fallback main.ts exited early (${fallbackMain.exitCode}): ${fallbackStderr}`);
        if (performance.now() - waitStart > 10_000) throw new Error(`fallback main.ts did not listen: ${fallbackStdout} ${fallbackStderr}`);
        await Bun.sleep(25);
      }
      expect(fallbackStdout).toContain('"pgLeaseMode":"transaction"');
      expect(fallbackStderr).toContain("postgres_lease_transaction_fallback");
    } finally {
      fallbackMain.kill("SIGTERM");
      expect(await fallbackMain.exited).toBe(0);
      await Promise.all([readFallbackOut, readFallbackErr]);
    }

    // 4. Native restore startup works with poolMode=transaction + direct leaseUrl and leaves zero idle-in-transaction.
    const witnessPath = join(dir, "restore-witness");
    initializeRecoveryCheckpointLedger(witnessPath);
    const journalPath = join(dir, "empty-journal.json");
    const journalJson = JSON.stringify({ version: 2, journal: [], objects: [], charges: [] });
    await Bun.write(journalPath, journalJson);
    const journalSha = new Bun.CryptoHasher("sha256").update(journalJson).digest("hex");
    account = await startPostgresAccount(
      { ...options, recoveryCheckpointPath: witnessPath },
      pooledUrl,
      () => {},
      { path: journalPath, sha256: journalSha },
      { poolMode: "transaction", poolMax: 4, leaseUrl: database.url },
    );
    await account.ready;
    expect(await admin`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'
    `).toEqual([]);
    expect(await leases()).toHaveLength(1);
    await account.stop();
    account = undefined;
    expect(await leases()).toEqual([]);
  } finally {
    clearTimeout(deadline);
    await txFallbackContender?.stop();
    await contender?.stop();
    await account?.stop();
    await admin.close();
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!testPostgresUrl).each([
  ["breaks", false],
  ["hangs", true],
] as const)("dedicated direct lease is lost when the business connection %s and then leads to another database than at startup", async (_, hangs) => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const other = await testPostgresDatabase(testPostgresUrl!);
  const target = new URL(testPostgresUrl!);
  const name = (url: string) => new URL(url).pathname.slice(1);
  // Stands in for a pooler that is pointed at a promoted standby while the old primary still runs. Both names have the
  // same length, so the startup message stays valid.
  let moved = false;
  /** Connections from before the move that never answer again. */
  const silent = new Set<Socket>();
  const sockets = new Set<Socket>();
  const proxy = createServer(client => {
    const server = connect(Number(target.port || 5432), target.hostname);
    let first = true;
    for (const socket of [client, server]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => { client.destroy(); server.destroy(); });
    }
    client.on("data", chunk => {
      if (silent.has(client)) return;
      server.write(first && moved ? Buffer.from(chunk.toString("latin1").replace(name(database.url), name(other.url)), "latin1") : chunk);
      first = false;
    });
    server.on("data", chunk => client.write(chunk));
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const business = new URL(database.url);
  business.hostname = "127.0.0.1";
  business.port = String((proxy.address() as { port: number }).port);
  const lost = Promise.withResolvers<void>();
  let losses = 0;
  let close: (() => Promise<void>) | undefined;
  try {
    close = await acquirePostgresRelayLease(business.href, () => { losses++; lost.resolve(); }, undefined, {
      poolMode: "transaction", leaseUrl: database.url, shared: true, heartbeatIntervalMs: 50, heartbeatTimeoutMs: 1_000,
    });
    // A business connection that breaks or is away says nothing about the lease.
    await Bun.sleep(200);
    for (const socket of sockets) socket.destroy();
    await Bun.sleep(300);
    expect(losses).toBe(0);

    moved = true;
    for (const socket of sockets) if (hangs) silent.add(socket); else socket.destroy();
    await Promise.race([lost.promise, Bun.sleep(3_000).then(() => { throw new Error("The lease outlived the move of the business connection"); })]);
    expect(losses).toBe(1);
  } finally {
    await close?.();
    for (const socket of sockets) socket.destroy();
    proxy.close();
    await database.close();
    await other.close();
  }
});

test.skipIf(!testPostgresUrl)("dedicated direct lease survives a startup that is longer than the server's idle-in-transaction limit", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  let losses = 0;
  try {
    await admin.unsafe(`ALTER DATABASE "${new URL(database.url).pathname.slice(1)}" SET idle_in_transaction_session_timeout = '100ms'`);
    const close = await acquirePostgresRelayLease(database.url, () => { losses++; }, async () => { await Bun.sleep(400); }, {
      poolMode: "transaction", leaseUrl: database.url,
    });
    await close();
    expect(losses).toBe(0);
  } finally {
    await admin.close();
    await database.close();
  }
});
