import { APIError, type DBAdapterInstance, type DBTransactionAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { DrizzleQueryError } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { pgAuthSchema } from "./pg-accounts-schema.ts";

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

export function pgAuthAdapter(db: BunSQLDatabase): DBAdapterInstance {
  const factory = drizzleAdapter(db, { provider: "pg", schema: pgAuthSchema, transaction: true });
  return options => {
    const adapter = factory(options);
    return {
      ...policyErrors(adapter),
      transaction: fn => adapter.transaction(tx => fn(policyErrors(tx))),
    };
  };
}
