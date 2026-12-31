import type { SQL, TransactionSQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { DeviceList } from "@bosun/identity";
import { pgOperation } from "./meta-retention.ts";
import { PgStore } from "./pg-store.ts";
import { abandonedOwner, requireStoppedApi } from "./serving.ts";
import {
  capturedCheckpointCharges, capturedPurgeCharges, mergeRestoredPurgeObjects, purgeBlobCharges, purgeCheckpointCharges,
  reconciledDeletionRows, savedPurgeCharges, verifiedPurgeCharges, verifyRestoredDeletion,
  type DeletionSnapshotRow, type PurgeCharge,
} from "./thread-deletion-restore.ts";
import { reconcileThreadPurge, type PurgeObject } from "./thread-purge.ts";

export interface PostgresDeletionRestore {
  path: string;
  sha256: string;
}

type JournalSnapshot = {
  journal: DeletionSnapshotRow[];
  objects: PurgeObject[];
} & ({ version: 1 } | { version: 2; charges: PurgeCharge[] });

async function journalRows(tx: TransactionSQL): Promise<DeletionSnapshotRow[]> {
  const rows = await tx<DeletionSnapshotRow[]>`
    SELECT account, position, thread, digest, marker, state
    FROM thread_deletion_journal ORDER BY account COLLATE "C", position
  `;
  return rows.map(row => ({ ...row, position: Number(row.position) }));
}

async function purgeRows(tx: TransactionSQL) {
  const rows = await tx<(PurgeObject & { journal_state: string | null })[]>`
    SELECT o.*, d.state AS journal_state FROM thread_purge_objects o
    LEFT JOIN thread_deletion_journal d USING (account, thread)
  `;
  return rows.map(row => ({ ...row, retry_at: Number(row.retry_at) }));
}

export async function exportPostgresDeletionJournal(client: SQL): Promise<Extract<JournalSnapshot, { version: 2 }>> {
  const abandoned = await abandonedOwner(client);
  return client.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
    if (!await requireStoppedApi(tx, abandoned)) throw new Error("Stop the PostgreSQL account service before exporting");
    const journal = [...reconciledDeletionRows(await journalRows(tx))];
    const objects = [...mergeRestoredPurgeObjects(await purgeRows(tx))];
    const [schema] = await tx`SELECT to_regclass('thread_purge_charges') IS NOT NULL AS migrated`;
    const charges = capturedPurgeCharges(journal, objects,
      await tx.unsafe<PurgeCharge[]>(purgeBlobCharges),
      capturedCheckpointCharges(journal, await tx.unsafe(purgeCheckpointCharges)),
      schema?.migrated ? await tx.unsafe<PurgeCharge[]>(savedPurgeCharges) : [],
    );
    return { version: 2, journal, objects, charges };
  });
}

export async function loadPostgresDeletionJournal({ path, sha256 }: PostgresDeletionRestore): Promise<JournalSnapshot> {
  if (!path || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("A journal snapshot path and SHA-256 are required");
  const bytes = await Bun.file(path).bytes();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Deletion journal snapshot does not match its trusted SHA-256");
  }
  const snapshot: JournalSnapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if ((snapshot?.version !== 1 && snapshot?.version !== 2) ||
      !Array.isArray(snapshot.journal) || !Array.isArray(snapshot.objects) ||
      (snapshot.version === 2 && !Array.isArray(snapshot.charges))) {
    throw new Error("Unsupported or incomplete deletion journal snapshot");
  }
  if (snapshot.version === 1 && snapshot.objects.length) {
    throw new Error("Pending purge objects require a fresh deletion journal export with quota evidence");
  }
  return snapshot;
}

/** Runs in one transaction that checks that this API serves the database. A takeover rolls back reconciliation. */
export async function restorePostgresDeletions(tx: TransactionSQL, snapshot: JournalSnapshot, fingerprint: string) {
  const store = new PgStore(drizzle(tx));
  const journal = [...reconciledDeletionRows(snapshot.journal, await journalRows(tx))];
  const states = new Map<string, string>();
  const scope = ({ account, thread }: Pick<DeletionSnapshotRow, "account" | "thread">) => JSON.stringify([account, thread]);
  let list: DeviceList | undefined;
  for (const row of journal) {
    const { account, thread } = row;
    if (list?.account !== account) {
      const entries = await store.devEntries(account);
      list = DeviceList.verify(entries.map(entry => JSON.parse(entry.envelope)), { account });
    }
    verifyRestoredDeletion(row, list, await store.head(thread, account), await store.genesisGrant(account, thread));
    states.set(scope(row), row.state);
  }
  const objects = mergeRestoredPurgeObjects(await purgeRows(tx), snapshot.objects.map(row => ({
    ...row, journal_state: states.get(scope(row)) ?? null,
  })));
  const charges = snapshot.version === 2 ? verifiedPurgeCharges(journal, snapshot.objects, snapshot.charges) : [];
  const [applied] = await tx`
    INSERT INTO relay_deletion_restore (fingerprint) VALUES (${fingerprint})
    ON CONFLICT DO NOTHING RETURNING fingerprint
  `;
  // The receipt is in the same backup and transaction as the fences. On retry
  // still verify continuity, but keep progress on jobs completed since then.
  if (!applied) return;

  for (const { account, position, thread, digest, marker } of journal) {
    await tx`INSERT INTO thread_deletion_journal (account, position, thread, digest, marker, state)
      VALUES (${account}, ${position}, ${thread}, ${digest}, ${marker}, 'pending')
      ON CONFLICT (account, position) DO UPDATE SET state = 'pending', purge_phase = 0`;
  }
  for (const { account, thread, blob, object_key, retry_at } of objects) {
    await tx`INSERT INTO thread_purge_objects (account, thread, blob, object_key, retry_at)
      VALUES (${account}, ${thread}, ${blob}, ${object_key}, ${retry_at})
      ON CONFLICT (account, thread, object_key) DO UPDATE SET retry_at = excluded.retry_at`;
  }
  for (const { account, thread, reservation, checkpoint_frame, bytes } of charges) {
    await tx`INSERT INTO thread_purge_charges (account, thread, reservation, checkpoint_frame, bytes)
      VALUES (${account}, ${thread}, ${reservation}, ${checkpoint_frame}, ${bytes})
      ON CONFLICT (account, thread, reservation) DO UPDATE SET bytes =
        GREATEST(thread_purge_charges.bytes, excluded.bytes)`;
  }
  for (const { account, thread } of journal) {
    await pgOperation(store.db, reconcileThreadPurge(account, thread));
  }
}
