import { APIError, type DBAdapterInstance, type DBTransactionAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { pgAuthSchema } from "./pg-accounts-schema.ts";

type PgTx = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

function policyErrors(adapter: DBTransactionAdapter): DBTransactionAdapter {
  const create: DBTransactionAdapter["create"] = async data => {
    try {
      return await adapter.create(data);
    } catch (error) {
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      if (cause instanceof Error && (cause.message === "Registration unavailable" || cause.message === "Account disabled")) {
        throw new APIError("FORBIDDEN", { message: cause.message });
      }
      throw error;
    }
  };
  return { ...adapter, create };
}

async function assertBootstrapUserAllowed(
  tx: PgTx,
  data: Record<string, unknown> | undefined,
  bootstrapEmail: string,
) {
  // Serialize with bosun_user_registration() so the first-admin check and insert are atomic.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(11635456, 1)`);
  const [admin] = await tx.execute(sql`SELECT 1 FROM relay_admin LIMIT 1`);
  if (admin) return;
  const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
  const verified = data?.emailVerified === true;
  if (email !== bootstrapEmail || !verified) {
    throw new APIError("FORBIDDEN", { message: "Registration unavailable" });
  }
}

export function pgAuthAdapter(db: BunSQLDatabase, bootstrapEmail?: string): DBAdapterInstance {
  const factory = drizzleAdapter(db, { provider: "pg", schema: pgAuthSchema, transaction: true });
  return options => {
    const adapter = factory(options);
    const wrap = (inner: DBTransactionAdapter, tx?: PgTx): DBTransactionAdapter => {
      const guarded = policyErrors(inner);
      if (bootstrapEmail === undefined) return guarded;
      const create: DBTransactionAdapter["create"] = async input => {
        if (input.model !== "user") return guarded.create(input);
        const payload = input.data as Record<string, unknown> | undefined;
        if (tx) {
          await assertBootstrapUserAllowed(tx, payload, bootstrapEmail);
          return guarded.create(input);
        }
        return db.transaction(async innerTx => {
          await assertBootstrapUserAllowed(innerTx, payload, bootstrapEmail);
          const txAdapter = drizzleAdapter(innerTx, {
            provider: "pg",
            schema: pgAuthSchema,
            transaction: false,
          })(options);
          return policyErrors(txAdapter).create(input);
        });
      };
      return { ...guarded, create };
    };
    return {
      ...wrap(adapter),
      transaction: fn => bootstrapEmail === undefined
        ? adapter.transaction(tx => fn(policyErrors(tx)))
        : db.transaction(tx => {
          const txAdapter = drizzleAdapter(tx, {
            provider: "pg",
            schema: pgAuthSchema,
            transaction: false,
          })(options);
          return fn(wrap(txAdapter, tx));
        }),
    };
  };
}
