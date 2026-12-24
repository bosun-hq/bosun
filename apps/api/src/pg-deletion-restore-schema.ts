import { pgTable, text } from "drizzle-orm/pg-core";

export const relayDeletionRestore = pgTable("relay_deletion_restore", {
  fingerprint: text("fingerprint").primaryKey(),
});
