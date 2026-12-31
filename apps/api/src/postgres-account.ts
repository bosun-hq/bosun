import { connectCluster } from "@bosun/cluster";
import { drizzle } from "drizzle-orm/bun-sql";
import { PgStore } from "./pg-store.ts";
import {
  acquirePostgresRelayLease, createPostgres, isPostgresUnavailable, migratePostgres, PostgresLeaseHeldError,
  type PostgresLeaseOptions, type PostgresPoolMode,
} from "./postgres.ts";
import { loadPostgresDeletionJournal, restorePostgresDeletions, type PostgresDeletionRestore } from "./postgres-deletion-restore.ts";
import { RotationPersistence } from "./recovery-checkpoints.ts";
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
  /** Optional dedicated direct PostgreSQL URL for holding the session advisory lease. */
  leaseUrl?: string;
  leaseHeartbeatIntervalMs?: number;
  leaseHeartbeatTimeoutMs?: number;
  /** Runs this process as one of several replicas. */
  cluster?: ClusterSettings;
  /**
   * Called when this replica starts to wait: for the end of an exclusive holder, such as a release without replica
   * support, or for PostgreSQL.
   */
  onStartupWait?: (reason: "exclusive_instance" | "postgres") => void;
}

export async function startPostgresAccount(
  options: RelayOptions, url: string, onLeaseLost: () => void,
  restore?: PostgresDeletionRestore, postgres?: PostgresAccountOptions,
) {
  if (restore && !options.recoveryCheckpointPath) {
    throw new Error("PostgreSQL restore requires the independent recovery witness");
  }
  if (restore && postgres?.cluster) throw new Error("PostgreSQL restore runs in a single process without Redis");
  const snapshot = restore && await loadPostgresDeletionJournal(restore);
  const client = createPostgres(url, {
    ...(postgres?.poolMode !== undefined && { poolMode: postgres.poolMode }),
    ...(postgres?.poolMax !== undefined && { max: postgres.poolMax }),
  });
  const leaseOptions: PostgresLeaseOptions | undefined = postgres ? {
    ...(postgres.poolMode !== undefined && { poolMode: postgres.poolMode }),
    ...(postgres.leaseUrl !== undefined && { leaseUrl: postgres.leaseUrl }),
    ...(postgres.leaseHeartbeatIntervalMs !== undefined && { heartbeatIntervalMs: postgres.leaseHeartbeatIntervalMs }),
    ...(postgres.leaseHeartbeatTimeoutMs !== undefined && { heartbeatTimeoutMs: postgres.leaseHeartbeatTimeoutMs }),
  } : undefined;
  let closeLease: (() => Promise<void>) | undefined;
  let shared: RelayCluster | undefined;
  const close = async (timeout?: number) => {
    try {
      await shared?.cluster.close();
      await client.close(timeout === undefined ? undefined : { timeout });
    } finally { await closeLease?.(); }
  };
  try {
    const db = drizzle(client);
    if (postgres?.cluster) {
      const { cluster } = shared = await joinCluster(postgres.cluster);
      const begin = db.transaction.bind(db);
      db.transaction = (...args) => {
        cluster.actors.fence();
        return begin(...args);
      };
    }
    const store = new PgStore(db, close);
    if (restore && snapshot) {
      // A restored listener must never bind while the target can still contain
      // readable ciphertext or an uncommitted terminal fence.
      closeLease = await acquirePostgresRelayLease(url, onLeaseLost, async tx => {
        await migratePostgres(client);
        const recovery = new RotationPersistence(store, options.recoveryCheckpointPath);
        try { await recovery.verify(); } finally { recovery.close(); }
        await restorePostgresDeletions(tx, snapshot, restore.sha256);
      }, leaseOptions);
    }
    const account = serveRelay(options, store, restore ? undefined : async (initialize, stopped) => {
      let waitingFor: "exclusive_instance" | "postgres" | undefined;
      for (;;) {
        let started = false;
        try {
          closeLease = await acquirePostgresRelayLease(url, onLeaseLost, async () => {
            started = true;
            await migratePostgres(client);
            await initialize();
          }, { ...leaseOptions, shared: shared !== undefined });
          return;
        } catch (error) {
          // All replicas restart when PostgreSQL does. Waiting here brings them back at once, while a process that
          // exits again and again is restarted later each time. A replica can also start before the last
          // single-instance process has stopped.
          const reason = error instanceof PostgresLeaseHeldError ? "exclusive_instance"
            : !started && isPostgresUnavailable(error) ? "postgres" : undefined;
          if (!shared || stopped() || !reason) throw error;
          if (waitingFor !== reason) postgres?.onStartupWait?.(waitingFor = reason);
          await Bun.sleep(250);
        }
      }
    }, undefined, true, shared);
    void account.ready.catch(() => account.stop()).catch(() => {});
    return account;
  } catch (error) {
    await close(0).catch(() => {});
    throw error;
  }
}
