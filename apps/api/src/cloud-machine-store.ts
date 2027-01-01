import { and, asc, count, eq, gt, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { cloudMachines as pgTable } from "./pg-cloud-schema.ts";
import type { PgStore } from "./pg-store.ts";
import { Store } from "./store.ts";

export const CLOUD_AGENTS = ["claude", "codex"] as const;
export type CloudAgent = typeof CLOUD_AGENTS[number];
/** `ready`: the machine joined the account. Whether it runs is for Berth to say. */
export type CloudPhase = "creating" | "ready" | "failed" | "deleting";

export interface CloudMachineRow {
  id: string;
  account: string;
  agent: CloudAgent;
  connection: string;
  sandbox: string | null;
  phase: CloudPhase;
  error: string | null;
  device: string | null;
  asleep: boolean;
  ticket: string | null;
  ticketExpires: number | null;
  createdAt: number;
  updatedAt: number;
}
export type CloudMachinePatch = Partial<Omit<CloudMachineRow, "id" | "account" | "agent" | "createdAt">>;

export interface CloudMachineStore {
  /** All machines, or those of one account. */
  list(account?: string): Promise<CloudMachineRow[]>;
  count(connection: string): Promise<number>;
  /** False when the account has a machine for this agent already. */
  insert(row: CloudMachineRow): Promise<boolean>;
  /** Changes the row only while it is in one of the phases `from`, and returns what it became. */
  update(id: string, from: readonly CloudPhase[], patch: CloudMachinePatch): Promise<CloudMachineRow | undefined>;
  /** Uses up a ticket. A machine keeps its identity, so another device cannot take its place. */
  redeem(ticket: string, device: string, now: number): Promise<CloudMachineRow | undefined>;
  remove(id: string): Promise<void>;
}

const sqliteMachines = sqliteTable("cloud_machines", {
  id: text().primaryKey(), account: text().notNull(), agent: text().notNull(), connection: text().notNull(),
  sandbox: text(), phase: text().notNull(), error: text(), device: text(),
  asleep: integer({ mode: "boolean" }).notNull().default(false),
  ticket: text(), ticketExpires: integer("ticket_expires"),
  createdAt: integer("created_at").notNull(), updatedAt: integer("updated_at").notNull(),
}, table => [uniqueIndex("cloud_machines_account_agent").on(table.account, table.agent), index("cloud_machines_connection").on(table.connection)]);
const sqliteSchema = [
  `CREATE TABLE IF NOT EXISTS cloud_machines (
    id TEXT PRIMARY KEY NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, connection TEXT NOT NULL,
    sandbox TEXT, phase TEXT NOT NULL, error TEXT, device TEXT, asleep INTEGER NOT NULL DEFAULT 0,
    ticket TEXT, ticket_expires INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS cloud_machines_account_agent ON cloud_machines (account, agent)",
  "CREATE INDEX IF NOT EXISTS cloud_machines_connection ON cloud_machines (connection)",
];

export function cloudMachineStore(store: Store | PgStore): CloudMachineStore {
  return store instanceof Store ? sqliteStore(store) : pgStore(store);
}

function pgStore({ db }: PgStore): CloudMachineStore {
  const t = pgTable;
  const first = (rows: unknown[]) => rows[0] as CloudMachineRow | undefined;
  return {
    list: async account => await db.select().from(t).where(account === undefined ? undefined : eq(t.account, account)).orderBy(asc(t.createdAt)) as CloudMachineRow[],
    count: async connection => (await db.select({ value: count() }).from(t).where(eq(t.connection, connection)))[0]!.value,
    insert: row => db.transaction(async tx => (await tx.insert(t).values(row).onConflictDoNothing().returning({ id: t.id })).length === 1),
    update: (id, from, patch) => db.transaction(async tx =>
      first(await tx.update(t).set(patch).where(and(eq(t.id, id), inArray(t.phase, [...from]))).returning())),
    redeem: (ticket, device, now) => db.transaction(async tx => {
      const row = first(await tx.update(t).set({ ticket: null, ticketExpires: null })
        .where(and(eq(t.ticket, ticket), gt(t.ticketExpires, now), eq(t.phase, "creating"))).returning());
      if (!row || (row.device !== null && row.device !== device)) return undefined;
      return first(await tx.update(t).set({ device }).where(eq(t.id, row.id)).returning());
    }),
    remove: async id => { await db.transaction(tx => tx.delete(t).where(eq(t.id, id))); },
  };
}

function sqliteStore(store: Store): CloudMachineStore {
  for (const statement of sqliteSchema) store.db.run(statement);
  const db = drizzle(store.db);
  const t = sqliteMachines;
  const first = (rows: unknown[]) => rows[0] as CloudMachineRow | undefined;
  return {
    list: async account => db.select().from(t).where(account === undefined ? undefined : eq(t.account, account)).orderBy(asc(t.createdAt)).all() as CloudMachineRow[],
    count: async connection => db.select({ value: count() }).from(t).where(eq(t.connection, connection)).all()[0]!.value,
    insert: async row => db.insert(t).values(row).onConflictDoNothing().returning({ id: t.id }).all().length === 1,
    update: async (id, from, patch) => first(db.update(t).set(patch).where(and(eq(t.id, id), inArray(t.phase, [...from]))).returning().all()),
    async redeem(ticket, device, now) {
      const row = first(db.update(t).set({ ticket: null, ticketExpires: null })
        .where(and(eq(t.ticket, ticket), gt(t.ticketExpires, now), eq(t.phase, "creating"))).returning().all());
      if (!row || (row.device !== null && row.device !== device)) return undefined;
      return first(db.update(t).set({ device }).where(eq(t.id, row.id)).returning().all());
    },
    async remove(id) { db.delete(t).where(eq(t.id, id)).run(); },
  };
}
