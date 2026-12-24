import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

const authTime = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("emailVerified").notNull().default(false),
  image: text("image"),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: authTime("expiresAt").notNull(),
  token: text("token").notNull().unique(),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
  ipAddress: text("ipAddress"),
  userAgent: text("userAgent"),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
}, table => [index("session_userId_idx").on(table.userId)]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("accessToken"),
  refreshToken: text("refreshToken"),
  idToken: text("idToken"),
  accessTokenExpiresAt: authTime("accessTokenExpiresAt"),
  refreshTokenExpiresAt: authTime("refreshTokenExpiresAt"),
  scope: text("scope"),
  password: text("password"),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
}, table => [
  index("account_userId_idx").on(table.userId),
  index("account_provider_lookup_idx").on(table.providerId, table.accountId),
]);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: authTime("expiresAt").notNull(),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
}, table => [index("verification_identifier_idx").on(table.identifier)]);

export const passkey = pgTable("passkey", {
  id: text("id").primaryKey(),
  name: text("name"),
  publicKey: text("publicKey").notNull(),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  credentialID: text("credentialID").notNull(),
  counter: bigint("counter", { mode: "number" }).notNull(),
  deviceType: text("deviceType").notNull(),
  backedUp: boolean("backedUp").notNull(),
  transports: text("transports"),
  createdAt: authTime("createdAt"),
  aaguid: text("aaguid"),
}, table => [index("passkey_userId_idx").on(table.userId), index("passkey_credentialID_idx").on(table.credentialID)]);

export const pgAuthSchema = { user, session, account, verification, passkey };

export const relayAdmin = pgTable("relay_admin", {
  singleton: integer("singleton").primaryKey(),
  userId: text("userId").notNull(),
}, table => [check("relay_admin_singleton", sql`${table.singleton} = 1`)]);

export const relayInvites = pgTable("relay_invites", {
  email: text("email").primaryKey(),
});

export const relayJoinAnnouncements = pgTable("relay_join_announcements", {
  rv: text("rv").primaryKey(),
  account: text("account").notNull(),
  at: bigint("at", { mode: "number" }).notNull(),
}, table => [
  index("relay_join_announcements_account").on(table.account, table.at),
  index("relay_join_announcements_at").on(table.at),
]);

export const relayAuthPolicy = pgTable("relay_auth_policy", {
  singleton: integer("singleton").primaryKey(),
  registration: text("registration").notNull(),
}, table => [
  check("relay_auth_policy_singleton", sql`${table.singleton} = 1`),
  check("relay_auth_policy_registration", sql`${table.registration} IN ('open', 'closed', 'invite')`),
]);

export const accountKeyVaults = pgTable("account_key_vaults", {
  account: text("account").notNull(),
  slot: text("slot").notNull(),
  generation: integer("generation").notNull(),
  envelope: text("envelope").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
}, table => [
  primaryKey({ columns: [table.account, table.slot] }),
  index("account_key_vaults_account").on(table.account),
]);
