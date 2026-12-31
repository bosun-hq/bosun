import { connectCluster } from "@bosun/cluster";
import { drizzle } from "drizzle-orm/bun-sql";
import { PgStore } from "./pg-store.ts";
import { isPostgresUnavailable, migratePostgres, renewablePostgres, type PostgresPoolMode } from "./postgres.ts";
import { loadPostgresDeletionJournal, restorePostgresDeletions, type PostgresDeletionRestore } from "./postgres-deletion-restore.ts";
import { RotationPersistence } from "./recovery-checkpoints.ts";
import { abandonedOwner, PostgresServing, REPLICAS_OWNER } from "./serving.ts";
import { serveRelay, type RelayCluster, type RelayOptions } from "./server.ts";

export interface ClusterSettings {
  /** Redis that every replica of this service uses. */
  url: string;
  prefix?: string;
  memberTtlMs?: number;
  heartbeatMs?: number;
}

export const DEFAULT_REDIS_PREFIX = "bosun:api:";

async function joinCluster(settings: ClusterSettings) {
  let target: Parameters<RelayCluster["attach"]>[0] | undefined;
  const cluster = await connectCluster({
    ...settings,
    prefix: settings.prefix ?? DEFAULT_REDIS_PREFIX,
    handler: {
      event: (account, event, view) => target?.event(account, event, view),
      resync: (account, view) => target?.resync(account, view),
    },
    peer: (from, body) => target?.peer(from, body),
    membership: held => target?.membership(held),
  });
  return { cluster, attach(value) { target = value; } } satisfies RelayCluster;
}

export interface PostgresAccountOptions {
  poolMode?: PostgresPoolMode;
  poolMax?: number;
  /** Runs this process as one of several replicas. */
  cluster?: ClusterSettings;
  /** Called when this process starts to wait for PostgreSQL. */
  onStartupWait?: () => void;
  /** Called when this process takes the work over from another one, or loses it to one. */
  onServingChange?: (serving: boolean) => void;
  servingCheckMs?: number;
  servingYieldMs?: number;
}

export async function startPostgresAccount(
  options: RelayOptions, url: string, restore?: PostgresDeletionRestore, postgres: PostgresAccountOptions = {},
) {
  if (restore && !options.recoveryCheckpointPath) {
    throw new Error("PostgreSQL restore requires the independent recovery witness");
  }
  if (restore && postgres.cluster) throw new Error("PostgreSQL restore runs in a single process without Redis");
  const snapshot = restore && await loadPostgresDeletionJournal(restore);
  const { client, renew } = renewablePostgres(url, {
    ...(postgres.poolMode !== undefined && { poolMode: postgres.poolMode }),
    ...(postgres.poolMax !== undefined && { max: postgres.poolMax }),
  });
  const ownership = new PostgresServing(client, postgres.cluster && REPLICAS_OWNER);
  let shared: RelayCluster | undefined;
  const close = async (timeout?: number) => {
    await shared?.cluster.close();
    await client.close(timeout === undefined ? undefined : { timeout });
  };
  try {
    const db = drizzle(client);
    if (postgres.cluster) shared = await joinCluster(postgres.cluster);
    const cluster = shared?.cluster;
    ownership.guard(db, cluster && (() => cluster.actors.fence()));
    const store = new PgStore(db, close, ownership.owner);
    if (restore && snapshot) {
      // A restored listener must never bind while the target can still contain
      // readable ciphertext or an uncommitted terminal fence.
      await migratePostgres(client);
      // The restored row names the API that ran when the backup was made. One that still works is not replaced: the URL
      // can be that of the wrong database.
      if (await abandonedOwner(client) === undefined || !await ownership.claim()) throw new Error("Stop the PostgreSQL account service before restoring");
      const recovery = new RotationPersistence(store, options.recoveryCheckpointPath);
      try { await recovery.verify(); } finally { recovery.close(); }
      await client.begin(async tx => {
        await tx`SELECT bosun_assert_serving(${ownership.owner})`;
        await restorePostgresDeletions(tx, snapshot, restore.sha256);
      });
    }
    const account = serveRelay(options, store, {
      async prepare(stopped) {
        for (let waiting = false; ;) {
          try { return await migratePostgres(client); } catch (error) {
            // Waiting brings the service back as soon as PostgreSQL is, while a process that exits again and again is
            // restarted later each time, or not at all.
            if (stopped() || !isPostgresUnavailable(error)) throw error;
            if (!waiting) postgres.onStartupWait?.();
            waiting = true;
            await Bun.sleep(250);
          }
        }
      },
      claim: claimOptions => ownership.claim(claimOptions),
      check: () => ownership.check(),
      vacant: () => ownership.vacant(),
      renew,
      async release() {
        // The others still work. When two stop at the same moment, the row stays, which is harmless.
        if (cluster && await cluster.others() > 0) return;
        await ownership.release();
      },
      ...(postgres.onServingChange && { onChange: postgres.onServingChange }),
      ...(postgres.servingCheckMs !== undefined && { checkIntervalMs: postgres.servingCheckMs }),
      ...(postgres.servingYieldMs !== undefined && { yieldMs: postgres.servingYieldMs }),
    }, undefined, shared);
    void account.ready.catch(() => account.stop()).catch(() => {});
    return account;
  } catch (error) {
    await ownership.release().catch(() => {});
    await close(0.001).catch(() => {});
    throw error;
  }
}
