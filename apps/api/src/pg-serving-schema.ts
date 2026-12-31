import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** One row: the API that serves this database. See serving.ts. */
export const relayServing = pgTable("relay_serving", {
  singleton: boolean("singleton").primaryKey(),
  owner: text("owner").notNull(),
  since: timestamp("since", { withTimezone: true }).notNull().defaultNow(),
}, table => [check("relay_serving_singleton", sql`${table.singleton}`)]);
