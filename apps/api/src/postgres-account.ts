import { drizzle } from "drizzle-orm/bun-sql";
import { PgStore } from "./pg-store.ts";
import {
  acquirePostgresRelayLease, createPostgres, migratePostgres,
  type PostgresLeaseOptions, type PostgresPoolMode,
} from "./postgres.ts";
import { loadPostgresDeletionJournal, restorePostgresDeletions, type PostgresDeletionRestore } from "./postgres-deletion-restore.ts";
import { RotationPersistence } from "./recovery-checkpoints.ts";
import { serveRelay, type RelayOptions } from "./server.ts";

export interface PostgresAccountOptions {
  poolMode?: PostgresPoolMode;
  poolMax?: number;
  leaseHeartbeatIntervalMs?: number;
  leaseHeartbeatTimeoutMs?: number;
}

export async function startPostgresAccount(
  options: RelayOptions, url: string, onLeaseLost: () => void,
  restore?: PostgresDeletionRestore, postgres?: PostgresAccountOptions,
) {
  if (restore && !options.recoveryCheckpointPath) {
    throw new Error("PostgreSQL restore requires the independent recovery witness");
  }
  const snapshot = restore && await loadPostgresDeletionJournal(restore);
  const client = createPostgres(url, {
    ...(postgres?.poolMode !== undefined && { poolMode: postgres.poolMode }),
    ...(postgres?.poolMax !== undefined && { max: postgres.poolMax }),
  });
  const leaseOptions: PostgresLeaseOptions | undefined = postgres ? {
    ...(postgres.poolMode !== undefined && { poolMode: postgres.poolMode }),
    ...(postgres.leaseHeartbeatIntervalMs !== undefined && { heartbeatIntervalMs: postgres.leaseHeartbeatIntervalMs }),
    ...(postgres.leaseHeartbeatTimeoutMs !== undefined && { heartbeatTimeoutMs: postgres.leaseHeartbeatTimeoutMs }),
  } : undefined;
  let closeLease: (() => Promise<void>) | undefined;
  const close = async (timeout?: number) => {
    try { await client.close(timeout === undefined ? undefined : { timeout }); }
    finally { await closeLease?.(); }
  };
  try {
    const store = new PgStore(drizzle(client), close);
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
    const account = serveRelay(options, store, restore ? undefined : async initialize => {
      closeLease = await acquirePostgresRelayLease(url, onLeaseLost, async () => {
        await migratePostgres(client);
        await initialize();
      }, leaseOptions);
    }, undefined, true);
    void account.ready.catch(() => account.stop()).catch(() => {});
    return account;
  } catch (error) {
    await close(0).catch(() => {});
    throw error;
  }
}
