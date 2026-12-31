import { expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgAccountDb } from "./pg-account-db.ts";
import type { PgStore } from "./pg-store.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import type { RelayOptions } from "./server.ts";
import { exportPostgresDeletionJournal } from "./postgres-deletion-restore.ts";
import { initializeRecoveryCheckpointLedger } from "./recovery-checkpoints.ts";
import { createPostgres } from "./postgres.ts";
import { isNotServing, PostgresServing, REPLICAS_OWNER } from "./serving.ts";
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

type Api = Awaited<ReturnType<typeof startPostgresAccount>>;
const YIELD_MS = 600;

const auth = (registration: "open" | "closed") => ({ origin: "https://api.test", secret: "s".repeat(40), registration, sendEmail: async () => {} });

async function setup(pooled = false) {
  const database = await testPostgresDatabase(testPostgresUrl!);
  const admin = createPostgres(database.url);
  const url = pooled ? Object.assign(new URL(testPostgresPoolerUrl!), { pathname: new URL(database.url).pathname }).href : database.url;
  const apis: Api[] = [];
  const events: string[] = [];
  return {
    admin, url, events, name: new URL(database.url).pathname.slice(1),
    async start(name: string, wait = true, options: Partial<RelayOptions> = {}, through = url) {
      const api = await startPostgresAccount({ hostname: "127.0.0.1", dbPath: ":memory:", ...options }, through, undefined, {
        ...(pooled && { poolMode: "transaction" as const }), servingCheckMs: 100, servingYieldMs: YIELD_MS,
        onServingChange(serving) { events.push(`${name} ${serving ? "serves" : "stopped"}`); },
      });
      apis.push(api);
      if (wait) await api.ready;
      return api;
    },
    /** What the first request after a switch of the traffic does. */
    request: async (api: Api) => (await fetch(`http://127.0.0.1:${api.port}/v0/anything`)).status,
    health: async (api: Api) => (await fetch(`http://127.0.0.1:${api.port}/health`)).status,
    owner: async () => (await admin<{ owner: string }[]>`SELECT owner FROM relay_serving`)[0]?.owner,
    async close() {
      for (const api of apis) await api.stop();
      await admin.close();
      await database.close();
    },
  };
}
const storeOf = (api: Api) => api.store as PgStore;
const write = (api: Api, account: string, seq = 1) =>
  storeOf(api).append("thr", 0, seq, new Uint8Array(32).fill(seq), "dev", "{}", 1, account);
const refused = (work: Promise<unknown>) => work.then(() => "stored", error => isNotServing(error) ? "refused" : String(error));
async function until(done: () => unknown, ms = 5_000) {
  for (const end = Date.now() + ms; !await done();) {
    if (Date.now() > end) throw new Error("Timed out");
    await Bun.sleep(20);
  }
}

test.skipIf(!testPostgresUrl)("an API that serves keeps no lock and no open transaction", async () => {
  const world = await setup();
  try {
    const api = await world.start("a");
    await write(api, "one");
    await Bun.sleep(300);
    const locks = await world.admin`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 1819504042
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    const open = await world.admin`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    expect([locks.length, open.length]).toEqual([0, 0]);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("a new API waits until it gets a request, then the old one cannot write any more", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new");
    // Berth asks for the health and then for nothing else until it switches the traffic.
    for (let i = 0; i < 5; i++) expect(await world.health(next)).toBe(200);
    expect((await fetch(`http://127.0.0.1:${next.port}/`)).status).toBe(200);
    await write(old, "one", 1);
    expect(await refused(write(next, "one", 2))).toBe("refused");

    expect(await world.request(next)).toBe(200);
    expect(await refused(write(old, "one", 2))).toBe("refused");
    expect(await refused(storeOf(old).enqueue("one", "cmd", "to", "from", "{}", Date.now(), 60_000))).toBe("refused");
    expect(await refused(storeOf(old).discPut("one", "dev", 1, "{}", 1))).toBe("refused");
    await write(next, "one", 2);
    expect((await storeOf(next).head("thr", "one"))?.seq).toBe(2);
    await until(async () => await world.health(old) === 503);
    expect(world.events.toSorted()).toEqual(["new serves", "old serves", "old stopped"]);

    // Berth stops the old one half a minute later. That takes nothing away from the new one.
    await old.stop();
    await write(next, "one", 3);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("a new API that never gets a request changes nothing for the old one", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new");
    await next.stop();
    await write(old, "one");
    await Bun.sleep(300);
    expect(await world.health(old)).toBe(200);
    expect(world.events).toEqual(["old serves"]);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("the old API takes over again when the traffic comes back", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new");
    await world.request(next);
    await until(() => world.events.includes("old stopped"));
    // The new one still runs, so a stray request does not make the two take turns.
    expect(await world.request(old)).toBe(503);
    await Bun.sleep(YIELD_MS);
    expect(await world.health(old)).toBe(200);
    expect(await world.request(old)).toBe(200);
    await write(old, "one");
    expect(await refused(write(next, "one", 2))).toBe("refused");

    // Berth removes the failed one in an orderly way. Then there is nothing to wait for.
    await until(() => world.events.includes("new stopped"));
    await Bun.sleep(YIELD_MS);
    await world.request(next);
    await until(() => world.events.filter(event => event === "old stopped").length === 2);
    await next.stop();
    expect(await world.request(old)).toBe(200);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("after a crash the next API starts to work with the first request", async () => {
  const world = await setup();
  try {
    const first = await world.start("first");
    await world.admin`UPDATE relay_serving SET owner = 'an API that crashed'`;
    await until(() => world.events.includes("first stopped"));
    const next = await world.start("next");
    expect(world.events).not.toContain("next serves");
    expect(await world.request(next)).toBe(200);
    await write(next, "one");
    await first.stop();
    expect(await world.health(next)).toBe(200);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("beside a release that holds the lock for its whole life, a new API is ready and takes over when it ends", async () => {
  const world = await setup();
  const legacy = createPostgres(world.url, { max: 1 });
  try {
    const session = await legacy.reserve();
    await session`SELECT pg_advisory_lock(1819504042, 2)`;
    const next = await world.start("new");
    expect(await world.health(next)).toBe(200);
    const early = world.request(next);
    await Bun.sleep(700);
    expect(world.events).toEqual([]);
    // The request that came first is answered as soon as the old release has stopped.
    await session`SELECT pg_advisory_unlock(1819504042, 2)`;
    expect(await early).toBe(200);
    await write(next, "one");

    // Going back: the old release takes the lock between two writes, and the new one stops working.
    await until(async () => (await session`SELECT pg_try_advisory_lock(1819504042, 2) AS held`)[0].held);
    expect(await refused(write(next, "one", 2))).toBe("refused");
    await until(() => world.events.includes("new stopped"));
    session.release();
  } finally {
    await legacy.close({ timeout: 0 });
    await world.close();
  }
}, 20_000);

test.skipIf(!testPostgresUrl)("the writes of different accounts do not wait for each other, and a takeover waits for all of them", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new");
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const slow = storeOf(old).db.transaction(async tx => {
      await tx.execute("SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:slow', 0))");
      entered.resolve();
      await release.promise;
      await tx.execute("INSERT INTO pair_burns (rv, until) VALUES ('slow', 1)");
    });
    await entered.promise;
    const at = performance.now();
    await Promise.all(Array.from({ length: 30 }, (_, i) => write(old, `account ${i}`)));
    expect(performance.now() - at).toBeLessThan(1000);

    const switched = world.request(next);
    await Bun.sleep(200);
    expect(world.events).toEqual(["old serves"]);
    release.resolve();
    await slow;
    expect(await switched).toBe(200);
    expect(await world.admin`SELECT 1 FROM pair_burns WHERE rv = 'slow'`).toHaveLength(1);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("nothing of the old API commits after the new one took over, however busy both are", async () => {
  const world = await setup();
  try {
    let current = await world.start("0");
    await world.admin`CREATE TABLE audit (n serial, writer text, owner text)`;
    const flood = (api: Api, name: string) => {
      let running = true;
      const workers = Array.from({ length: 8 }, async () => {
        while (running) {
          await storeOf(api).db.transaction(async tx => {
            // The owner as PostgreSQL knows it when the row is written.
            await tx.execute(`INSERT INTO audit (writer, owner) SELECT '${name}', owner FROM relay_serving`);
          }).catch(error => { if (!isNotServing(error)) throw error; });
        }
      });
      return async () => { running = false; await Promise.all(workers); };
    };
    const names = new Map<string, string>([[(await world.owner())!, "0"]]);
    let stop = flood(current, "0");
    for (let i = 1; i <= 4; i++) {
      const next = await world.start(String(i));
      const stopNext = flood(next, String(i));
      await Bun.sleep(100);
      expect(await world.request(next)).toBe(200);
      names.set((await world.owner())!, String(i));
      await Bun.sleep(100);
      await stop();
      await current.stop();
      current = next;
      stop = stopNext;
    }
    await stop();
    const rows = await world.admin<{ writer: string; owner: string }[]>`SELECT writer, owner FROM audit ORDER BY n`;
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.filter(row => names.get(row.owner) !== row.writer)).toEqual([]);
    expect(new Set(rows.map(row => row.writer)).size).toBe(5);
  } finally { await world.close(); }
}, 30_000);

test.skipIf(!testPostgresUrl)("an export needs an API that has stopped", async () => {
  const world = await setup();
  try {
    const api = await world.start("a");
    await expect(exportPostgresDeletionJournal(world.admin)).rejects.toThrow("Stop the PostgreSQL account service");
    await api.stop();
    expect(await world.owner()).toBe("");
    expect((await exportPostgresDeletionJournal(world.admin)).version).toBe(2);
    // A crash leaves the owner. Nobody works, so there is nothing to stop.
    await world.admin`UPDATE relay_serving SET owner = 'an API that crashed'`;
    expect((await exportPostgresDeletionJournal(world.admin)).version).toBe(2);
  } finally { await world.close(); }
}, 20_000);

test.skipIf(!testPostgresUrl)("a restore refuses the database of an API that works", async () => {
  const world = await setup();
  const dir = await mkdtemp(join(tmpdir(), "bosun-serving-"));
  try {
    const api = await world.start("a");
    const owner = await world.owner();
    const journal = JSON.stringify({ version: 2, journal: [], objects: [], charges: [] });
    const path = join(dir, "journal.json"), recoveryCheckpointPath = join(dir, "witness");
    await Bun.write(path, journal);
    initializeRecoveryCheckpointLedger(recoveryCheckpointPath);
    await expect(startPostgresAccount({ hostname: "127.0.0.1", dbPath: ":memory:", recoveryCheckpointPath }, world.url,
      { path, sha256: new Bun.CryptoHasher("sha256").update(journal).digest("hex") })).rejects.toThrow("Stop the PostgreSQL account service");
    expect(await world.owner()).toBe(owner!);
    await write(api, "one");
  } finally {
    await world.close();
    await rm(dir, { recursive: true });
  }
}, 20_000);

test.skipIf(!testPostgresUrl)("an API that was replaced cannot change anything outside of a transaction either", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new");
    const at = Date.now();
    const { n } = await storeOf(old).enqueue("one", "cmd", "to", "from", "{}", at, 60_000);
    await storeOf(old).markDelivered([n!], at);
    await world.request(next);
    const store = storeOf(old), accounts = pgAccountDb(store.db, "open");
    expect(await Promise.all([
      store.markDelivered([n!], at), store.ack("one", "cmd", "to", "from", at), store.setLastSeen("one", "dev", at),
      store.burnPair("rv", at), store.prunePairBurns(at), accounts.addInvite("a@b.test"), accounts.deleteVault("one"),
      accounts.deleteVault("one", "slot"), accounts.pruneVaults("one", 1),
    ].map(refused))).toEqual(Array(9).fill("refused"));
    expect(await storeOf(next).ack("one", "cmd", "to", "from", at)).toBe(true);
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("after a rollback the registration policy is that of the API that works", async () => {
  const world = await setup();
  const policy = async () => (await world.admin`SELECT registration FROM relay_auth_policy`)[0].registration;
  try {
    const old = await world.start("old", true, { accountAuth: auth("open") });
    const next = await world.start("new", true, { accountAuth: auth("closed") });
    expect(await world.request(next)).toBe(200);
    expect(await policy()).toBe("closed");
    await next.stop();
    await until(async () => await world.health(old) === 200 && world.events.includes("old stopped"));
    expect(await world.request(old)).toBe(200);
    expect(await policy()).toBe("open");
  } finally { await world.close(); }
});

test.skipIf(!testPostgresUrl)("an API that fails to take over gives the work back, is not ready, and recovers by itself", async () => {
  const world = await setup();
  try {
    const old = await world.start("old");
    const next = await world.start("new", true, { accountAuth: auth("open") });
    await world.admin`ALTER TABLE relay_auth_policy RENAME TO hidden`;
    expect(await world.request(next)).toBe(500);
    expect(await world.owner()).toBe("");
    await until(() => world.events.includes("old stopped"));
    // The one that still can takes the work back, and the broken one does not take it again.
    expect(await world.request(old)).toBe(200);
    expect(await world.request(next)).toBe(503);
    await write(old, "one");
    await old.stop();
    await Bun.sleep(1000);
    expect(await world.health(next)).toBe(503);

    await world.admin`ALTER TABLE hidden RENAME TO relay_auth_policy`;
    await until(async () => await world.health(next) === 200, 10_000);
    expect(world.events.at(-1)).toBe("new serves");
    await write(next, "one", 2);
  } finally { await world.close(); }
}, 20_000);

test.skipIf(!testPostgresUrl)("a connection that was cut without a word does not keep the API from noticing a takeover", async () => {
  const world = await setup();
  const target = new URL(world.url);
  const pairs: [Socket, Socket][] = [];
  const proxy = createServer(near => {
    const far = connect(Number(target.port), target.hostname);
    pairs.push([near, far]);
    near.on("error", () => far.destroy()).pipe(far);
    far.on("error", () => near.destroy()).pipe(near);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const through = Object.assign(new URL(world.url), { port: String((proxy.address() as { port: number }).port) }).href;
    const api = await world.start("a", true, {}, through);
    for (const [near, far] of pairs.splice(0)) { near.unpipe(far); far.unpipe(near); near.pause(); far.pause(); }
    // Hangs on a dead connection until the API replaces it.
    await until(() => storeOf(api).setLastSeen("one", "dev", 1).then(() => true, () => false), 30_000);
    // The prepared reads go to the new connections, too.
    expect(await storeOf(api).relayAccount("nobody")).toBeNull();
    expect(await storeOf(api).pending("dev", 0, "one", 0, 5)).toEqual([]);
    await until(async () => await world.health(api) === 200);
    await world.admin`UPDATE relay_serving SET owner = 'another API'`;
    await until(() => world.events.includes("a stopped"), 15_000);
    for (const pair of pairs) for (const socket of pair) socket.destroy();
  } finally {
    proxy.close();
    await world.close();
  }
}, 60_000);

test.skipIf(!testPostgresUrl)("the API stays when its connections end, and works again when PostgreSQL does", async () => {
  const world = await setup();
  // One connection of its own, so that it never ends another one that it needs. Bun 1.4.3 can hang then.
  const killer = createPostgres(world.url, { max: 1 });
  try {
    const api = await world.start("a");
    await write(api, "one", 1);
    for (let i = 0; i < 5; i++) {
      await killer`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
      await Bun.sleep(50);
    }
    // A write that hangs ends when the API replaces its connections, after two checks without an answer.
    await until(() => write(api, "one", 2).then(() => true, () => false), 15_000);
    await until(async () => await world.health(api) === 200);
    expect(world.events).toEqual(["a serves"]);
  } finally {
    await killer.close();
    await world.close();
  }
}, 30_000);

/** Bun 1.4.3 sometimes leaves a pool like this after its connections were cut: every query fails at once, for good. */
const breakConnections = (api: Api) => (storeOf(api).db as unknown as { $client: { close(options: { timeout: number }): Promise<void> } }).$client.close({ timeout: 0.001 });

test.skipIf(!testPostgresUrl)("connections that fail for good are replaced", async () => {
  const world = await setup();
  try {
    const api = await world.start("a");
    await write(api, "one", 1);
    await breakConnections(api);
    await until(() => write(api, "one", 2).then(() => true, () => false));
    await until(async () => await world.health(api) === 200);
    expect(world.events).toEqual(["a serves"]);

    const next = await world.start("b");
    await breakConnections(next);
    await until(async () => { await world.request(next); return world.events.includes("b serves"); });
    await write(next, "one", 3);
  } finally { await world.close(); }
}, 20_000);

test.skipIf(!testPostgresUrl || !testPostgresPoolerUrl || !testPgBouncerAdminUrl)("PgBouncer pauses at once while the API runs through it, and the API goes on after RESUME", async () => {
  const world = await setup(true);
  let paused = false;
  try {
    const api = await world.start("a");
    await write(api, "one", 1);
    // PAUSE waits for every open transaction of this database.
    await runPgBouncerAdminCommand(testPgBouncerAdminUrl!, `PAUSE ${world.name}`, 3_000);
    paused = true;
    const during = write(api, "one", 2);
    await Bun.sleep(300);
    await runPgBouncerAdminCommand(testPgBouncerAdminUrl!, `RESUME ${world.name}`);
    paused = false;
    await during;
    await Promise.all(Array.from({ length: 50 }, (_, i) => write(api, `account ${i}`)));
    expect(world.events).toEqual(["a serves"]);
  } finally {
    if (paused) await runPgBouncerAdminCommand(testPgBouncerAdminUrl!, `RESUME ${world.name}`).catch(() => {});
    await world.close();
  }
});

test.skipIf(!testPostgresUrl)("replicas work beside replicas of a release that shares the lock for its whole life, and one API alone waits", async () => {
  const world = await setup();
  const legacy = createPostgres(world.url, { max: 1 });
  try {
    await (await world.start("migrates")).stop();
    await world.admin`DELETE FROM relay_serving`;
    const session = await legacy.reserve();
    await session`SELECT pg_advisory_lock_shared(1819504042, 2)`;
    const replicas = Array.from({ length: 3 }, () => new PostgresServing(world.admin, REPLICAS_OWNER));
    expect(await Promise.all(replicas.map(replica => replica.claim({ vacant: true })))).toEqual([true, true, true]);
    expect(await replicas[0]!.check()).toBe("serving");
    const alone = new PostgresServing(world.admin);
    expect(await alone.claim({ vacant: true })).toBe(false);
    const waiting = alone.claim();
    await Bun.sleep(700);
    expect(await replicas[0]!.check()).toBe("serving");
    await session`SELECT pg_advisory_unlock_shared(1819504042, 2)`;
    session.release();
    expect(await waiting).toBe(true);
    expect(await replicas[0]!.check()).toBe("lost");
  } finally {
    await legacy.close({ timeout: 0 });
    await world.close();
  }
});
