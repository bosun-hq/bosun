import { and, asc, count, eq, getTableColumns, lt, lte, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { relayAccounts as relayAccountsTable } from "./pg-store-schema.ts";
import { accountKeyVaults, relayAdmin, relayAuthPolicy, relayInvites, relayJoinAnnouncements, session, user } from "./pg-accounts-schema.ts";
import type { Registration } from "./accounts.ts";

export const pgRelayAccount = async (db: BunSQLDatabase, accountId: string) =>
  (await db.select().from(relayAccountsTable).where(eq(relayAccountsTable.accountId, accountId)).limit(1))[0] ?? null;

export function pgAccountDb(db: BunSQLDatabase, registration: Registration) {
  return {
    async init() {
      await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 1)`);
        await tx.insert(relayAuthPolicy).values({ singleton: 1, registration })
          .onConflictDoUpdate({ target: relayAuthPolicy.singleton, set: { registration } });
      });
    },
    async isAdmin(userId: string) {
      return (await db.select({ userId: relayAdmin.userId }).from(relayAdmin).where(eq(relayAdmin.userId, userId)).limit(1)).length !== 0;
    },
    async hasAdmin() {
      return (await db.select({ singleton: relayAdmin.singleton }).from(relayAdmin).limit(1)).length !== 0;
    },
    async invite(email: string) {
      return (await db.select().from(relayInvites).where(eq(relayInvites.email, email.toLowerCase())).limit(1)).length !== 0;
    },
    async addInvite(email: string) {
      await db.insert(relayInvites).values({ email: email.toLowerCase() }).onConflictDoNothing();
    },
    async webAccount(userId: string) {
      return (await db.select().from(relayAccountsTable).where(eq(relayAccountsTable.userId, userId)).limit(1))[0] ?? null;
    },
    async findUser(email: string) {
      return (await db.select({ id: user.id, emailVerified: user.emailVerified }).from(user)
        .where(eq(user.email, email.toLowerCase())).limit(1))[0] ?? null;
    },
    adminAccounts() {
      return db.select({ ...getTableColumns(relayAccountsTable), email: user.email }).from(relayAccountsTable)
        .innerJoin(user, eq(user.id, relayAccountsTable.userId)).orderBy(relayAccountsTable.createdAt);
    },
    async disable(accountId: string) {
      return db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 2)`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${accountId}::text, 0))`);
        const [row] = await tx.update(relayAccountsTable).set({ disabled: 1 })
          .where(eq(relayAccountsTable.accountId, accountId)).returning({ userId: relayAccountsTable.userId });
        if (!row) return false;
        await tx.delete(session).where(eq(session.userId, row.userId));
        return true;
      });
    },
    async claimAnnouncement(account: string, rv: string, at: number) {
      return db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 3)`);
        await tx.delete(relayJoinAnnouncements).where(lte(relayJoinAnnouncements.at, at - 3_600_000));
        if ((await tx.select({ rv: relayJoinAnnouncements.rv }).from(relayJoinAnnouncements)
          .where(eq(relayJoinAnnouncements.rv, rv)).limit(1)).length) return "rv_busy" as const;
        const [usage] = await tx.select({ value: count() }).from(relayJoinAnnouncements)
          .where(eq(relayJoinAnnouncements.account, account));
        if (usage!.value >= 5) return "rate_limit" as const;
        await tx.insert(relayJoinAnnouncements).values({ rv, account, at });
      });
    },
    async createAccount(input: {
      accountId: string; userId: string; email: string; emailVerified: boolean;
      envelope: string; hash: Uint8Array; now: number; reset?: { old: string; session: string };
    }) {
      const { accountId, userId, email, emailVerified, envelope, hash, now } = input;
      return db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 2)`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${accountId}::text, 0))`);
        const [existing] = await tx.select().from(relayAccountsTable).where(eq(relayAccountsTable.userId, userId)).limit(1);
        if (input.reset) {
          const { old, session: sid } = input.reset;
          if (!existing || existing.disabled || existing.accountId !== old) return "account_changed";
          const [proof] = await tx.execute(sql`SELECT 1 FROM verification v JOIN session s ON s.id = ${sid}
            WHERE s."userId" = ${userId} AND v.identifier = ${"bosun:email-reset:" + sid}
              AND v.value = ${JSON.stringify([old, email.toLowerCase()])} AND v."expiresAt" > CURRENT_TIMESTAMP`);
          if (!proof) return "reauth_required";
        } else if (existing) {
          if (existing.disabled) return "disabled";
          if (existing.accountId === accountId) {
            const [stored] = await tx.execute<{ envelope: string }>(
              sql`SELECT envelope FROM devlist WHERE account = ${accountId} AND seq = 1`,
            );
            if (stored?.envelope === envelope) return "duplicate";
          }
          return "account_exists";
        }
        if (!input.reset && registration !== "open") {
          const [admin] = await tx.select().from(relayAdmin).where(eq(relayAdmin.userId, userId)).limit(1);
          const [invite] = registration === "invite" && emailVerified
            ? await tx.select().from(relayInvites).where(eq(relayInvites.email, email.toLowerCase())).limit(1)
            : [];
          if (!admin && !invite) return "registration_unavailable";
        }
        const [head] = await tx.execute(sql`SELECT 1 FROM devlist WHERE account = ${accountId} LIMIT 1`);
        if (head) return "account_exists";
        if (input.reset) {
          if (await pgRelayAccount(tx, accountId)) return "account_exists";
          await tx.update(relayAccountsTable).set({ disabled: 1, userId: "retired:" + input.reset.old })
            .where(eq(relayAccountsTable.accountId, input.reset.old));
          await tx.execute(sql`DELETE FROM session WHERE "userId" = ${userId} AND id <> ${input.reset.session}`);
        }
        const [inserted] = await tx.insert(relayAccountsTable).values({ accountId, userId, createdAt: now, quota: existing?.quota ?? null })
          .onConflictDoNothing().returning({ accountId: relayAccountsTable.accountId });
        if (!inserted) {
          if (input.reset) throw new Error("Concurrent account binding");
          return "account_exists";
        }
        await tx.execute(sql`INSERT INTO devlist (account, seq, hash, envelope, received_at)
          VALUES (${accountId}, 1, ${Buffer.from(hash)}, ${envelope}, ${now})`);
        return "created";
      });
    },
    async listVaults(accountId: string) {
      return db.select().from(accountKeyVaults).where(eq(accountKeyVaults.account, accountId)).orderBy(asc(accountKeyVaults.slot));
    },
    async getVault(accountId: string, slot: string) {
      return (await db.select().from(accountKeyVaults)
        .where(and(eq(accountKeyVaults.account, accountId), eq(accountKeyVaults.slot, slot))).limit(1))[0] ?? null;
    },
    /** Writes the slot only while it still holds `prior`. */
    async putVault(accountId: string, slot: string, generation: number, envelope: string, updatedAt: number, prior: string | undefined) {
      return db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bosun:account:' || ${accountId}::text, 0))`);
        const [current] = await tx.select({ envelope: accountKeyVaults.envelope }).from(accountKeyVaults)
          .where(and(eq(accountKeyVaults.account, accountId), eq(accountKeyVaults.slot, slot))).limit(1);
        if (current?.envelope !== prior) return false;
        await tx.insert(accountKeyVaults).values({ account: accountId, slot, generation, envelope, updatedAt })
          .onConflictDoUpdate({ target: [accountKeyVaults.account, accountKeyVaults.slot], set: { generation, envelope, updatedAt } });
        return true;
      });
    },
    async deleteVault(accountId: string, slot?: string) {
      if (slot) {
        await db.delete(accountKeyVaults).where(and(eq(accountKeyVaults.account, accountId), eq(accountKeyVaults.slot, slot)));
      } else {
        await db.delete(accountKeyVaults).where(eq(accountKeyVaults.account, accountId));
      }
    },
    async pruneVaults(accountId: string, minGeneration: number) {
      await db.delete(accountKeyVaults).where(and(eq(accountKeyVaults.account, accountId), lt(accountKeyVaults.generation, minGeneration)));
    },
  };
}
