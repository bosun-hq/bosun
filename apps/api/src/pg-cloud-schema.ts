import { bigint, boolean, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

/** Machines that this server rents for an account from Berth (`cloud-machines.ts`). One for each account and agent. */
export const cloudMachines = pgTable("cloud_machines", {
  id: text().primaryKey(),
  account: text().notNull(),
  agent: text().notNull(),
  connection: text().notNull(),
  sandbox: text(),
  phase: text().notNull(),
  error: text(),
  /** The machine in the device list, known once it has used its ticket. */
  device: text(),
  /** The person put it to sleep, so it is not kept awake. */
  asleep: boolean().notNull().default(false),
  /** SHA-256 of the one-time ticket that the machine signs in with. */
  ticket: text(),
  ticketExpires: bigint("ticket_expires", { mode: "number" }),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
}, table => [
  uniqueIndex("cloud_machines_account_agent").on(table.account, table.agent),
  index("cloud_machines_connection").on(table.connection),
]);
