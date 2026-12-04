import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Preserve the ISO date strings written by the existing Better Auth SQLite adapter.
const authTime = text;

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("emailVerified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: authTime("expiresAt").notNull(),
  token: text("token").notNull().unique(),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
  ipAddress: text("ipAddress"),
  userAgent: text("userAgent"),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
}, table => [index("session_userId_idx").on(table.userId)]);

export const account = sqliteTable("account", {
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

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: authTime("expiresAt").notNull(),
  createdAt: authTime("createdAt").notNull(),
  updatedAt: authTime("updatedAt").notNull(),
}, table => [index("verification_identifier_idx").on(table.identifier)]);

export const passkey = sqliteTable("passkey", {
  id: text("id").primaryKey(),
  name: text("name"),
  publicKey: text("publicKey").notNull(),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  credentialID: text("credentialID").notNull(),
  counter: integer("counter").notNull(),
  deviceType: text("deviceType").notNull(),
  backedUp: integer("backedUp", { mode: "boolean" }).notNull(),
  transports: text("transports"),
  createdAt: authTime("createdAt"),
  aaguid: text("aaguid"),
}, table => [index("passkey_userId_idx").on(table.userId), index("passkey_credentialID_idx").on(table.credentialID)]);

export const sqliteAuthSchema = { user, session, account, verification, passkey };
