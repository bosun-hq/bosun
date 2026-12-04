import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text } from "drizzle-orm/pg-core";

export const relaySqliteImport = pgTable("relay_sqlite_import", {
  singleton: boolean("singleton").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
}, table => [check("relay_sqlite_import_singleton", sql`${table.singleton}`)]);
