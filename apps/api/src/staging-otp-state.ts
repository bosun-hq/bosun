import { sql } from "drizzle-orm";
import type { PgStore } from "./pg-store.ts";
import { Store } from "./store.ts";

export const testerAttemptWindowMs = 15 * 60_000;
export const testerAddressAttempts = 3;
export const testerTotalAttempts = 15;
const attemptPrefix = "bosun:staging-attempt:";
const claimId = (email: string) => `bosun:staging-claim:${email}`;
type Reservation = { ticket: string } | { blocked: "address" | "global" };

/** Private, expiring Better Auth verification rows. Their identifiers are outside its OTP namespace. */
export function stagingOtpState(store: Store | PgStore) {
  const row = (identifier: string, value: string, expiresAt: number, now: number, id = crypto.randomUUID()) => ({
    id, identifier, value, expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date(now).toISOString(),
  });
  function sqliteInsert(entry: ReturnType<typeof row>, store: Store) {
    store.db.run('INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      [entry.id, entry.identifier, entry.value, entry.expiresAt, entry.createdAt, entry.createdAt]);
  }
  const postgresInsert = (e: ReturnType<typeof row>) => sql`INSERT INTO "verification"
    (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
    VALUES (${e.id}, ${e.identifier}, ${e.value}, ${e.expiresAt}::timestamptz, ${e.createdAt}::timestamptz, ${e.createdAt}::timestamptz)`;
  return {
    async reserve(email: string, now: number): Promise<Reservation> {
      const entry = row(attemptPrefix + email, "", now + testerAttemptWindowMs, now);
      const admitted = (total: number, address: number): Reservation => total >= testerTotalAttempts ? { blocked: "global" }
        : address >= testerAddressAttempts ? { blocked: "address" } : { ticket: entry.id };
      if (store instanceof Store) return store.db.transaction(() => {
        const cutoff = new Date(now).toISOString();
        const pattern = attemptPrefix + "%";
        store.db.run('DELETE FROM "verification" WHERE identifier LIKE ? AND "expiresAt" <= ?', [pattern, cutoff]);
        const counts = store.db.query<{ total: number; address: number }, [string, string]>(
          'SELECT count(*) AS total, count(CASE WHEN identifier = ? THEN 1 END) AS address FROM "verification" WHERE identifier LIKE ?',
        ).get(entry.identifier, pattern)!;
        const result = admitted(counts.total, counts.address);
        if ("ticket" in result) sqliteInsert(entry, store);
        return result;
      })();
      return store.db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 4)`);
        const pattern = attemptPrefix + "%";
        const cutoff = new Date(now).toISOString();
        await tx.execute(sql`DELETE FROM "verification" WHERE identifier LIKE ${pattern} AND "expiresAt" <= ${cutoff}::timestamptz`);
        const [counts] = await tx.execute<{ total: number; address: number }>(sql`
          SELECT count(*)::int AS total, count(*) FILTER (WHERE identifier = ${entry.identifier})::int AS address
          FROM "verification" WHERE identifier LIKE ${pattern}`);
        const result = admitted(counts!.total, counts!.address);
        if ("ticket" in result) await tx.execute(postgresInsert(entry));
        return result;
      });
    },
    async accepted(ticket: string) {
      if (store instanceof Store) store.db.run('DELETE FROM "verification" WHERE id = ?', [ticket]);
      else await store.db.execute(sql`DELETE FROM "verification" WHERE id = ${ticket}`);
    },
    async rememberClaim(email: string, session: string, expiresAt: number, now: number) {
      const entry = row(claimId(email), session, expiresAt, now);
      if (store instanceof Store) sqliteInsert(entry, store);
      else await store.db.execute(postgresInsert(entry));
    },
    async mayBind(email: string, session: string, now: number) {
      const cutoff = new Date(now).toISOString();
      if (store instanceof Store) return !!store.db.query(
        'SELECT 1 FROM "verification" WHERE identifier = ? AND value = ? AND "expiresAt" > ? LIMIT 1',
      ).get(claimId(email), session, cutoff);
      const [found] = await store.db.execute(sql`SELECT 1 FROM "verification"
        WHERE identifier = ${claimId(email)} AND value = ${session} AND "expiresAt" > ${cutoff}::timestamptz LIMIT 1`);
      return !!found;
    },
  };
}
