import { sql } from "drizzle-orm";
import { bigint, check, customType, index, integer, pgTable, primaryKey, text, unique, uniqueIndex } from "drizzle-orm/pg-core";

const bytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => "bytea" });
const counter = (name: string) => bigint(name, { mode: "number" });
const rowNumber = () => counter("n").primaryKey().generatedByDefaultAsIdentity();

export const records = pgTable("records", {
  account: text("account").notNull(), thread: text("thread").notNull(),
  epoch: counter("epoch").notNull(), seq: counter("seq").notNull(), hash: bytes("hash").notNull(),
  envelope: text("envelope").notNull(), receivedAt: counter("received_at").notNull(),
}, t => [primaryKey({ columns: [t.account, t.thread, t.epoch, t.seq] })]);

export const heads = pgTable("heads", {
  account: text("account").notNull(), thread: text("thread").notNull(),
  epoch: counter("epoch").notNull(), seq: counter("seq").notNull(), hash: bytes("hash").notNull(),
  writer: text("writer").notNull(),
}, t => [primaryKey({ columns: [t.account, t.thread] })]);

export const mailbox = pgTable("mailbox", {
  n: rowNumber(), account: text("account").notNull(), id: text("id").notNull(),
  recipient: text("recipient").notNull(), sender: text("sender").notNull(), envelope: text("envelope").notNull(),
  createdAt: counter("created_at").notNull(), expiresAt: counter("expires_at").notNull(),
  deliveredAt: counter("delivered_at"), ackedAt: counter("acked_at"), revokedAt: counter("revoked_at"),
}, t => [
  unique().on(t.account, t.recipient, t.sender, t.id),
  index("mailbox_recipient_n").on(t.account, t.recipient, t.n),
  index("mailbox_live_quota").on(t.account, t.recipient, t.expiresAt).where(sql`${t.ackedAt} IS NULL AND ${t.revokedAt} IS NULL`),
  index("mailbox_sender_id").on(t.account, t.sender, t.id),
  index("mailbox_expiry").on(t.expiresAt),
  index("mailbox_legacy_id").on(t.id).where(sql`${t.account} = ''`),
]);

export const meta = pgTable("meta", {
  n: rowNumber(), thread: text("thread").notNull(), envelope: text("envelope").notNull(),
  receivedAt: counter("received_at").notNull(), account: text("account"),
}, t => [index("meta_account_thread_n").on(t.account, t.thread, t.n)]);

export const metaStream = pgTable("meta_stream", {
  account: text("account").notNull(), thread: text("thread").notNull(), seq: counter("seq").notNull(),
  hash: text("hash").notNull(), digest: text("digest").notNull(),
  rowId: counter("row_id").notNull().unique().references(() => meta.n),
}, t => [
  primaryKey({ columns: [t.account, t.thread, t.seq] }),
  index("meta_stream_digest").on(t.account, t.thread, t.digest, t.seq),
]);

export const metaCheckpoints = pgTable("meta_checkpoints", {
  account: text("account").notNull(), thread: text("thread").notNull(),
  seq: counter("seq").notNull(), hash: text("hash").notNull(),
  bytes: counter("bytes").notNull(), frame: text("frame").notNull(),
}, t => [primaryKey({ columns: [t.account, t.thread] })]);

export const metaCheckpointPins = pgTable("meta_checkpoint_pins", {
  account: text("account").notNull(), thread: text("thread").notNull(), blob: text("blob").notNull(),
}, t => [
  primaryKey({ columns: [t.account, t.blob, t.thread] }),
  index("meta_checkpoint_pins_thread").on(t.account, t.thread),
]);

export const metaUsage = pgTable("meta_usage", {
  account: text("account").notNull(), thread: text("thread").notNull(),
  rows: counter("rows").notNull(), bytes: counter("bytes").notNull(),
}, t => [primaryKey({ columns: [t.account, t.thread] })]);

export const relayAccounts = pgTable("relay_accounts", {
  accountId: text("accountId").primaryKey(), userId: text("userId").notNull().unique(),
  createdAt: counter("createdAt").notNull(), quota: counter("quota"), disabled: integer("disabled").default(0).notNull(),
});

export const relayPresence = pgTable("relay_presence", {
  account: text("account").notNull(), device: text("device").notNull(), lastSeen: counter("last_seen").notNull(),
}, t => [primaryKey({ columns: [t.account, t.device] })]);

export const pairBurns = pgTable("pair_burns", {
  rv: text("rv").primaryKey(), until: counter("until").notNull(),
}, t => [index("pair_burns_until").on(t.until)]);

export const devlist = pgTable("devlist", {
  account: text("account").notNull(), seq: counter("seq").notNull(), hash: bytes("hash").notNull(),
  envelope: text("envelope").notNull(), receivedAt: counter("received_at").notNull(),
  recoveryGeneration: integer("recovery_generation").default(0).notNull(),
}, t => [
  primaryKey({ columns: [t.account, t.seq] }),
  check("devlist_recovery_generation_range", sql`${t.recoveryGeneration} BETWEEN 0 AND 64`),
  uniqueIndex("devlist_recovery_generation").on(t.account, t.recoveryGeneration).where(sql`${t.recoveryGeneration} > 0`),
]);

export const recoveryRotationAborts = pgTable("recovery_rotation_aborts", {
  account: text("account").notNull(),
  seq: counter("seq").notNull(),
  hash: bytes("hash").notNull(),
  abortedAt: counter("aborted_at").notNull(),
}, t => [
  primaryKey({ columns: [t.account, t.seq, t.hash] }),
  check("recovery_rotation_aborts_seq", sql`${t.seq} > 1`),
  check("recovery_rotation_aborts_hash_len", sql`octet_length(${t.hash}) = 32`),
]);

export const discovery = pgTable("discovery", {
  account: text("account").notNull(), author: text("author").notNull(), seq: counter("seq").notNull(),
  envelope: text("envelope").notNull(), receivedAt: counter("received_at").notNull(),
}, t => [primaryKey({ columns: [t.account, t.author] })]);

export const grants = pgTable("grants", {
  n: rowNumber(), scope: text("scope").notNull(), key: text("key").notNull(), recipient: text("recipient").notNull(),
  author: text("author").notNull(), envelope: text("envelope").notNull(), receivedAt: counter("received_at").notNull(),
  account: text("account").notNull(),
  recoveryGeneration: integer("recovery_generation").default(0).notNull(),
}, t => [
  unique("grants_recovery_slot").on(t.scope, t.key, t.recipient, t.author, t.recoveryGeneration),
  check("grants_recovery_generation_range", sql`${t.recoveryGeneration} BETWEEN 0 AND 64`),
  check("grants_recovery_generation_recipient", sql`${t.recoveryGeneration} = 0 OR ${t.recipient} = ${t.account}`),
  index("grants_recipient_n").on(t.recipient, t.n),
  index("grants_account_recipient_n").on(t.account, t.recipient, t.n),
  index("grants_account_scope").on(t.account, t.scope),
]);

export const keyCommits = pgTable("key_commits", {
  scope: text("scope").notNull(), key: text("key").notNull(), commitHash: text("commit_hash").notNull(),
}, t => [primaryKey({ columns: [t.scope, t.key] })]);

export const threadDeletionJournal = pgTable("thread_deletion_journal", {
  account: text("account").notNull(),
  position: counter("position").notNull(),
  thread: text("thread").notNull(),
  digest: text("digest").notNull(),
  marker: text("marker").notNull(),
  state: text("state").$type<"pending" | "purged">().notNull(),
  purgePhase: integer("purge_phase").notNull().default(0),
}, t => [
  primaryKey({ columns: [t.account, t.position] }),
  unique().on(t.account, t.thread),
  index("thread_deletion_pending").on(t.account, t.position).where(sql`${t.state} = 'pending'`),
  check("thread_deletion_purge_phase", sql`${t.purgePhase} BETWEEN 0 AND 2`),
  check("thread_deletion_position", sql`${t.position} BETWEEN 1 AND 9007199254740991`),
  check("thread_deletion_marker_bytes", sql`octet_length(${t.marker}) <= 1024`),
  check("thread_deletion_state", sql`${t.state} IN ('pending', 'purged')`),
]);
