import { bigint, index, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";

export const accountSettings = pgTable("account_settings", {
  account: text("account").notNull(),
  key: text("key").notNull(),
  slot: text("slot").notNull(),
  author: text("author").notNull(),
  rev: bigint("rev", { mode: "number" }).notNull(),
  cursor: bigint("cursor", { mode: "number" }).notNull(),
  envelope: text("envelope").notNull(),
}, table => [
  primaryKey({ columns: [table.account, table.key, table.slot, table.author] }),
  unique().on(table.account, table.cursor),
  index("account_settings_by_slot").on(table.account, table.slot, table.author),
]);

export const accountSettingsHeads = pgTable("account_settings_heads", {
  account: text("account").primaryKey(),
  cursor: bigint("cursor", { mode: "number" }).notNull(),
});
