import { bigint, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

export const pushRegistrations = pgTable("push_registrations", {
  account: text().notNull(), device: text().notNull(), state: text().notNull(),
}, table => [primaryKey({ columns: [table.account, table.device] })]);

export const pushTokenOwners = pgTable("push_token_owners", {
  token: text().primaryKey(), account: text().notNull(), device: text().notNull(),
}, table => [index("push_token_device").on(table.account, table.device)]);

export const pushWakeDedupe = pgTable("push_wake_dedupe", {
  account: text().notNull(), writer: text().notNull(), kind: text().notNull(), id: text().notNull(),
  at: bigint({ mode: "number" }).notNull(),
}, table => [primaryKey({ columns: [table.account, table.writer, table.kind, table.id] }), index("push_wake_expiry").on(table.at)]);
