import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

export const relayBlobs = pgTable("relay_blobs", {
  account: text("account").notNull(),
  blob: text("blob").notNull(),
  objectKey: text("object_key").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
  state: text("state").notNull(),
  ticket: text("ticket").unique(),
  device: text("device").notNull(),
  expires: bigint("expires", { mode: "number" }).notNull(),
  cleanupAfter: bigint("cleanup_after", { mode: "number" }).notNull().default(0),
  publishedKey: text("published_key"),
  checkpointOnly: integer("checkpoint_only").notNull().default(0),
  checkpointStage: text("checkpoint_stage"),
  thread: text("thread"),
  purgeThread: text("purge_thread"),
  checkpointOwner: text("checkpoint_owner"),
  quotaReleased: integer("quota_released").notNull().default(0),
}, t => [
  primaryKey({ columns: [t.account, t.blob] }),
  index("relay_blobs_expires").on(t.expires),
  index("relay_blobs_thread").on(t.account, t.thread).where(sql`${t.thread} IS NOT NULL`),
  index("relay_blobs_purge").on(t.account, t.purgeThread).where(sql`${t.purgeThread} IS NOT NULL`),
]);

export const threadPurgeObjects = pgTable("thread_purge_objects", {
  account: text("account").notNull(), thread: text("thread").notNull(), blob: text("blob").notNull(),
  objectKey: text("object_key").notNull(), retryAt: bigint("retry_at", { mode: "number" }).notNull(),
}, t => [
  primaryKey({ columns: [t.account, t.thread, t.objectKey] }),
  index("thread_purge_objects_blob").on(t.account, t.blob),
  index("thread_purge_objects_retry").on(t.retryAt),
]);

export const threadPurgeCharges = pgTable("thread_purge_charges", {
  account: text("account").notNull(), thread: text("thread").notNull(), reservation: text("reservation").notNull(),
  checkpointFrame: text("checkpoint_frame"),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
}, t => [
  primaryKey({ columns: [t.account, t.thread, t.reservation] }),
  check("thread_purge_charge_nonnegative", sql`${t.bytes} >= 0`),
]);

export const metaBlobReservations = pgTable("meta_blob_reservations", {
  account: text("account").primaryKey().notNull(), frame: text("frame").notNull(),
  expires: bigint("expires", { mode: "number" }).notNull(),
  charge: bigint("charge", { mode: "number" }).notNull(),
});

export const metaBlobCredits = pgTable("meta_blob_credits", {
  account: text("account").notNull(), blob: text("blob").notNull(),
}, t => [primaryKey({ columns: [t.account, t.blob] })]);


export const metaBlobHolds = pgTable("meta_blob_holds", {
  account: text("account").notNull(), blob: text("blob").notNull(),
}, t => [primaryKey({ columns: [t.account, t.blob] })]);
