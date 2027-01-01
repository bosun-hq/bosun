import { createHmac, timingSafeEqual } from "node:crypto";
import { CoordinationError, type Cluster } from "@bosun/cluster";
import { passkey } from "@better-auth/passkey";
import { ed25519Verify, httpDeviceAuthDigest, parseDeviceHttpAuthHeader, sha256 } from "@bosun/crypto";
import {
  DeviceList, entryHash, isAccountId, isDeviceId, isRecoveryVaultSlot, parseRecoveryVaultEnvelope,
  verifyRecoveryVaultEnvelope, type RecoveryVaultSummary,
} from "@bosun/identity";
import { b64u, fromB64u, isRelayLoopback, MessageBudget, RateWindow } from "@bosun/protocol";
import { betterAuth, APIError, type Where } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { getMigrations } from "better-auth/db/migration";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { emailOTP } from "better-auth/plugins";
import { Store } from "./store.ts";
import type { PgStore } from "./pg-store.ts";
import { pgAccountDb } from "./pg-account-db.ts";
import { sqliteAuthSchema } from "./sqlite-accounts-schema.ts";
import { pgAuthAdapter } from "./pg-auth-adapter.ts";
import { RECOVERY_ROTATE_ABORT_PATH, RECOVERY_ROTATE_PATH, recoveryError } from "./recovery-admission.ts";
import { machineSignIn } from "./machine-sign-in.ts";
import { parseDevice, validated } from "./wire.ts";
import { isPrivateStagingOtp, isStagingAccountOrigin, randomEmailOtp, stagingDeletionFixtureEmail, stagingEmails, stagingOtp, type StagingOtpConfig } from "./staging-otp.ts";
import { stagingOtpState, testerAttemptWindowMs } from "./staging-otp-state.ts";
import { InProcessActorHost } from "./actor.ts";
import { normalizeWebOrigins } from "./cors.ts";
import { localNativeOAuthStates, sharedNativeOAuthStates, type NativeOAuthSession } from "./native-oauth-state.ts";
import { oauthPage } from "./oauth-pages.ts";
import { localOtpCooldown, sharedOtpCooldown } from "./otp-cooldown.ts";
import { claimNonce, credentialKey, SharedBudget, sharedAuthRateLimit, type BudgetLimit } from "./shared-state.ts";

export type Registration = "closed" | "invite" | "open";
export type EmailSender = (message: { email: string; otp: string }) => Promise<void>;
export interface AccountOptions {
  origin: string;
  /** Additional browser origins allowed to call account HTTP/WS APIs (CORS + Origin allowlist). */
  webOrigins?: readonly string[];
  secret: string;
  registration?: Registration;
  /** Optional normalized email restricted to claim the initial admin slot before any admin exists. */
  bootstrapEmail?: string;
  sendEmail?: EmailSender;
  stagingFixedOtp?: boolean;
  testerOtp?: StagingOtpConfig;
  /** Disable only for local fixtures that exercise many sign-ins at once. */
  rateLimit?: boolean;
  github?: { clientId: string; clientSecret: string };
  google?: { clientId: string; clientSecret: string };
}

export interface RelayAccount {
  accountId: string;
  userId: string;
  createdAt: number;
  quota: number | null;
  disabled: number;
}

type JoinAnnouncement = {
  v: 0; t: "join_announce"; rv: string; device: string; role: "client" | "machine"; expiresAt: number;
};

type Awaitable<T> = T | Promise<T>;
type Claim = "rv_busy" | "rate_limit" | undefined;
interface Services {
  announce(account: string, notice: JoinAnnouncement, claim: () => Awaitable<Claim>): Awaitable<Claim | "expired" | "no_sponsor">;
  sponsorOnline(account: string): Awaitable<boolean>;
  sponsorReachable?(account: string): Awaitable<boolean>;
  listOf(account: string): Awaitable<DeviceList>;
  online(account: string, device: string): Awaitable<boolean>;
  notifyReset?(account: string): Awaitable<void>;
  disable(account: string): Awaitable<void>;
  withAccount?<T>(account: string, fn: () => Promise<T>): Promise<T>;
  recovery?: {
    configured(): boolean;
    available(): boolean;
    rotate(req: Request, ip: string, session: () => Promise<{ userId: string; createdAt: number } | null>): Promise<Response>;
    abort(req: Request, ip: string): Promise<Response>;
  };
  webPushPublicKey?: string;
  /** The machine and account of a one-time ticket that this server gave to a machine it made (`cloud-machines.ts`). */
  redeemCloudTicket?(ticket: unknown, device: string): Promise<{ id: string; account: string } | undefined>;
  /** Shares sign-in state and limits with the other replicas. `withAccount` must then hold the shared account turn. */
  cluster?: Cluster;
  now(): number;
}

const MAX_GENESIS = 4096;
const CLIENT_IP_HEADER = "x-bosun-relay-client-ip";
export const LOGIN_METHODS_PATH = "/v0/account/login-methods";
const LOGIN_FRESH_SECONDS = 300;
type SocialProvider = "github" | "google";
const SOCIAL_NAMES: Record<SocialProvider, string> = { github: "GitHub", google: "Google" };
const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseBootstrapEmail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const normalized = trimmed.toLowerCase();
  if (
    normalized.length > 254 ||
    /[\u0000-\u0020\u007f,;<>"'`\\()]/.test(normalized) ||
    !VALID_EMAIL.test(normalized)
  ) {
    throw new Error("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  }
  const parts = normalized.split("@");
  if (parts.length !== 2) {
    throw new Error("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  }
  const [local, domain] = parts as [string, string];
  if (
    !local ||
    local.length > 64 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !domain ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    domain.includes("..") ||
    domain.split(".").some(label => label.length === 0)
  ) {
    throw new Error("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  }
  return normalized;
}
const invalidOtp = () => APIError.from("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });
const testerReauthError = "tester_reauth_unavailable";
const testerSensitiveAuthPaths = new Set([
  "/passkey/generate-register-options", "/passkey/verify-registration", "/passkey/update-passkey", "/passkey/delete-passkey",
  "/link-social", "/unlink-account", "/change-email", "/change-password", "/set-password", "/delete-user", "/delete-user/callback",
]);
const noStore = { "Cache-Control": "no-store" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const reject = (error: string, status: number) => json({ error }, status);
const html = (body: string) => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Bosun relay</title><main>${body}<p role="status"></p></main><script type="module" src="/admin/client.js"></script></html>`,
  { headers: { ...noStore, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" } },
);
const escape = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const iso = (at: number | undefined) => at === undefined || at > 8.64e15 ? "—" : new Date(at).toISOString();

export function relayAccount(store: Store, account: string): RelayAccount | null;
export function relayAccount(store: Store | PgStore, account: string): Awaitable<RelayAccount | null>;
export function relayAccount(store: Store | PgStore, account: string): Awaitable<RelayAccount | null> {
  if (!(store instanceof Store)) return store.relayAccount(account);
  return store.db.query<RelayAccount, [string]>("SELECT * FROM relay_accounts WHERE accountId = ?").get(account);
}

export function relayAccounts(store: Store | PgStore, options: AccountOptions, services: Services) {
  if (options.stagingFixedOtp && !isStagingAccountOrigin(options.origin)) {
    throw new Error("Fixed email OTP requires a staging account origin");
  }
  const registration = options.registration ?? "invite";
  const bootstrapEmail = parseBootstrapEmail(options.bootstrapEmail);
  const sqlite = store instanceof Store ? store : undefined;
  const pg = store instanceof Store ? undefined : pgAccountDb(store.db, registration);
  const url = new URL(options.origin);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isRelayLoopback(url.hostname));
  if (url.origin !== options.origin || !secure || options.secret.length < 32) {
    throw new Error("relay accounts require an HTTPS origin (or HTTP on loopback) and a Better Auth secret of at least 32 characters");
  }
  const webOrigins = normalizeWebOrigins(options.webOrigins, { allowLoopbackHttp: isRelayLoopback(url.hostname) });
  const allowedOrigins = new Set<string>([options.origin, ...webOrigins]);
  // Narrowly opt into SameSite=None; Secure only when an explicit distinct HTTPS web origin is allowlisted.
  const crossOriginHttps = url.protocol === "https:" && webOrigins.some(origin => origin !== options.origin);
  const isAllowedOrigin = (reqOrigin: string | null): reqOrigin is string =>
    reqOrigin !== null && allowedOrigins.has(reqOrigin);
  const isAdmin = (userId: string) => pg ? pg.isAdmin(userId)
    : !!sqlite!.db.query("SELECT 1 FROM relay_admin WHERE userId = ?").get(userId);
  const invite = (email: string) => pg ? pg.invite(email)
    : !!sqlite!.db.query("SELECT 1 FROM relay_invites WHERE email = ?").get(email.toLowerCase());
  const webAccount = (userId: string) => pg ? pg.webAccount(userId)
    : sqlite!.db.query<RelayAccount, [string]>("SELECT * FROM relay_accounts WHERE userId = ?").get(userId);
  const findUser = (email: string) => pg ? pg.findUser(email)
    : sqlite!.db.query<{ id: string; emailVerified: number }, [string]>(
      'SELECT id, "emailVerified" FROM "user" WHERE email = ?',
    ).get(email.toLowerCase());

  const hasAdmin = () => pg ? pg.hasAdmin() : !!sqlite!.db.query("SELECT 1 FROM relay_admin").get();
  const signupAllowed = async (email: string) => {
    if (!(await hasAdmin())) {
      return bootstrapEmail === undefined || email.trim().toLowerCase() === bootstrapEmail;
    }
    return registration === "open" || (registration === "invite" && await invite(email));
  };
  const otpRecipients = new RateWindow(3);
  const sharedOtpRecipients = services.cluster?.window("otp-recipient", 3);
  const otpLimited = () => new APIError("TOO_MANY_REQUESTS", { code: "RATE_LIMITED", message: "Try again later" });
  const otpSendFailures = new WeakSet<object>();
  const testerOtp = options.stagingFixedOtp ? options.testerOtp : undefined;
  const fixedCode = testerOtp?.code;
  if (testerOtp?.emails.size && (!fixedCode || !isPrivateStagingOtp(fixedCode))) throw new Error("Named testers require a private OTP");
  const isBuiltInFixture = (email: string) => options.stagingFixedOtp === true && stagingEmails.includes(email.toLowerCase());
  const isTester = (email: string) => testerOtp?.emails.has(email.toLowerCase()) === true;
  const resetAllowed = (email: string) => !isTester(email) && (!isBuiltInFixture(email) || email.toLowerCase() === stagingDeletionFixtureEmail);
  const isFixtureEmail = (email: string) => isBuiltInFixture(email) || isTester(email);
  const fixtureOnly = options.stagingFixedOtp === true && !options.sendEmail;
  const testerState = stagingOtpState(store);
  const budgetWarnings = new RateWindow(1);
  const activeClaim = (email: string) => {
    const claim = testerOtp?.claims.get(email);
    return claim && claim.expiresAt > Date.now() ? claim : undefined;
  };
  async function testerAccess(email: string) {
    const user = await findUser(email);
    const bound = user && await webAccount(user.id);
    if (bound) return !bound.disabled && user?.emailVerified && fixedCode ? { code: fixedCode } : undefined;
    const claim = activeClaim(email);
    if (claim && (user || await signupAllowed(email))) return { code: claim.code, claimUntil: claim.expiresAt };
  }

  const utf8 = new TextEncoder();
  /** A provider the user unlinked is never linked again by a same-email sign-in; only an explicit link clears it. */
  const unlinkedId = (userId: string, providerId: string) => `bosun:unlinked-social:${userId}:${providerId}`;
  const UNLINK_FOREVER_MS = 100 * 365 * 24 * 3600_000;

  const { cluster } = services;
  const budget = (name: string, all: BudgetLimit, each: BudgetLimit) =>
    cluster ? new SharedBudget(cluster, name, all, each) : new MessageBudget(all, each);
  const nativeOAuth = cluster ? sharedNativeOAuthStates(cluster, options.secret) : localNativeOAuthStates(services.now);
  const oauthPolls = budget("oauth-poll", { perSecond: 40, burst: 80 }, { perSecond: 2, burst: 20 });
  const oauthStateFromPollSecret = (pollSecret: string): string | null => {
    try {
      const raw = fromB64u(pollSecret);
      if (raw.length !== 32) return null;
      return b64u(sha256(utf8.encode("bosun/oauth-state/v1"), raw));
    } catch {
      return null;
    }
  };

  const auth = betterAuth({
    baseURL: options.origin,
    ...(webOrigins.length > 0 && { trustedOrigins: [options.origin, ...webOrigins] }),
    secret: options.secret,
    database: store instanceof Store
      ? drizzleAdapter(drizzle(store.db), { provider: "sqlite", schema: sqliteAuthSchema })
      : pgAuthAdapter(store.db, bootstrapEmail),
    telemetry: { enabled: false },
    // Where the browser lands when a provider answers an attempt that Better Auth can no longer match.
    onAPIError: { errorURL: `${options.origin}/v0/auth/oauth/failed` },
    logger: { disabled: true },
    rateLimit: { enabled: options.rateLimit ?? true, ...(cluster && { customStorage: sharedAuthRateLimit(cluster) }) },
    hooks: {
      before: createAuthMiddleware(async ctx => {
        // An explicit link of a provider the user unlinked earlier lifts the block on it.
        if (ctx.path === "/link-social" && typeof ctx.body?.provider === "string") {
          const session = await loginSession(ctx.headers ?? new Headers());
          if (session) {
            const { adapter } = await auth.$context;
            await adapter.deleteMany({ model: "verification", where: [{ field: "identifier", value: unlinkedId(session.user.id, ctx.body.provider) }] });
          }
        }
        if (sharedOtpRecipients && options.rateLimit !== false) {
          // `generateOTP` cannot wait, so the shared limit is applied before Better Auth creates the code.
          const recipient = ctx.path === "/email-otp/request-email-change" ? ctx.body?.newEmail
            : ctx.path === "/email-otp/send-verification-otp" && (ctx.body?.type === "sign-in" || ctx.body?.type === "change-email")
              ? ctx.body.email : undefined;
          if (typeof recipient === "string" && await sharedOtpRecipients.take(credentialKey(recipient.toLowerCase()))) throw otpLimited();
        }
        if (!options.stagingFixedOtp) return;
        if (testerOtp?.emails.size && ctx.path && testerSensitiveAuthPaths.has(ctx.path)) {
          const session = await loginSession(ctx.headers ?? new Headers());
          if (session && isTester(session.user.email)) {
            throw APIError.from("FORBIDDEN", { code: testerReauthError, message: "Shared staging sign-in cannot authorize security changes" });
          }
        }
        const email = typeof ctx.body?.email === "string" ? ctx.body.email.toLowerCase() : undefined;
        if (!email) return;
        const issue = ctx.path === "/email-otp/send-verification-otp" && ctx.body.type === "sign-in";
        const verify = ctx.path === "/sign-in/email-otp";
        if (isTester(email)) {
          if (issue) {
            const access = await testerAccess(email);
            return { context: { context: { stagingTesterCode: access?.code } } };
          }
          if (verify) {
            const reservation = options.rateLimit === false ? undefined : await testerState.reserve(email, Date.now());
            if (reservation && "blocked" in reservation) {
              if (budgetWarnings.take(reservation.blocked, performance.now())) {
                console.warn(JSON.stringify({ ev: "staging_tester_otp_budget_exhausted", scope: reservation.blocked,
                  windowSeconds: testerAttemptWindowMs / 1000 }));
              }
              throw invalidOtp();
            }
            const access = await testerAccess(email);
            if (!access || ctx.body.otp !== access.code) throw invalidOtp();
            return { context: { context: { stagingTesterLogin: {
              email, ticket: reservation?.ticket, claimUntil: access.claimUntil,
            } } } };
          }
        }
        if (verify && fixtureOnly && !isBuiltInFixture(email)) throw invalidOtp();
      }),
      after: createAuthMiddleware(async ctx => {
        if (otpSendFailures.has(ctx.context)) {
          otpSendFailures.delete(ctx.context);
          return Response.json(
            { code: "EMAIL_DELIVERY_FAILED", message: "Email sign-in unavailable" },
            { status: 503, headers: noStore },
          );
        }
        const login = "stagingTesterLogin" in ctx.context ? ctx.context.stagingTesterLogin as
          { email: string; ticket?: string; claimUntil?: number } | undefined : undefined;
        const session = ctx.context.newSession;
        if (ctx.path === "/sign-in/email-otp" && session?.user.emailVerified && resetAllowed(session.user.email)) {
          const owner = await webAccount(session.user.id);
          if (owner && !owner.disabled) await ctx.context.internalAdapter.createVerificationValue({
            identifier: "bosun:email-reset:" + session.session.id, value: JSON.stringify([owner.accountId, session.user.email.toLowerCase()]),
            expiresAt: new Date(Date.now() + LOGIN_FRESH_SECONDS * 1000),
          });
        }
        if (!login || !session || session.user.email.toLowerCase() !== login.email) return;
        if (login.claimUntil) await testerState.rememberClaim(login.email, session.session.id, login.claimUntil, Date.now());
        if (login.ticket) await testerState.accepted(login.ticket);
      }),
    },
    session: { freshAge: LOGIN_FRESH_SECONDS },
    // Only the guarded account route can mutate these sign-in methods.
    disabledPaths: ["/unlink-account", "/passkey/delete-passkey", "/email-otp/request-email-change", "/email-otp/change-email"],
    advanced: {
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      ...(crossOriginHttps && {
        defaultCookieAttributes: { sameSite: "none", secure: true, httpOnly: true },
      }),
    },
    // Same-email OAuth sign-ins auto-merge only when the provider reports the email as verified, except providers explicitly
    // unlinked by the user. Do not list `trustedProviders`: it skips the verified check, and GitHub returns unverified emails.
    account: {
      encryptOAuthTokens: true,
      // Only an explicit link, asked for from the settings after a fresh sign-in, may bring an account with another address.
      accountLinking: { enabled: true, allowDifferentEmails: true },
    },
    ...((options.github || options.google) ? { socialProviders: {
      ...(options.github ? { github: options.github } : {}),
      ...(options.google ? { google: options.google } : {}),
    } } : {}),
    // PostgreSQL enforces user/session guards in the adapter transaction. An unlink is stored as a verification row.
    databaseHooks: {
      account: { create: { before: async (account) => {
        const { adapter } = await auth.$context;
        if (await adapter.findOne({ model: "verification", where: [{ field: "identifier", value: unlinkedId(account.userId, account.providerId) }] })) {
          throw new APIError("BAD_REQUEST", { code: "ACCOUNT_NOT_LINKED", message: "account_not_linked" });
        }
      } } },
      ...(!pg ? {
        user: { create: { before: async (user) => {
          if (await signupAllowed(user.email) && (user.emailVerified || (registration === "open" && await hasAdmin()))) return;
          throw new APIError("FORBIDDEN", { message: "Registration unavailable" });
        } } },
        session: { create: { before: async (session) => {
          if ((await webAccount(session.userId))?.disabled) throw new APIError("FORBIDDEN", { message: "Account disabled" });
        } } },
      } : {}),
    },
    plugins: [
      emailOTP({
        expiresIn: 300,
        allowedAttempts: 3,
        storeOTP: "hashed",
        resendStrategy: "rotate",
        rateLimit: { window: 60, max: 3 },
        changeEmail: { enabled: true },
        generateOTP({ email, type }, ctx) {
          if (type === "sign-in" || type === "change-email") {
            if (!sharedOtpRecipients && options.rateLimit !== false && !otpRecipients.take(email.toLowerCase(), performance.now())) {
              throw otpLimited();
            }
            if (isBuiltInFixture(email)) return stagingOtp;
            if (type === "sign-in" && isTester(email)) {
              const code = ctx && "stagingTesterCode" in ctx.context ? ctx.context.stagingTesterCode : undefined;
              return typeof code === "string" ? code : randomEmailOtp(fixedCode);
            }
            if (type === "change-email" && fixtureOnly) throw invalidOtp();
          }
          return randomEmailOtp(fixedCode);
        },
        async sendVerificationOTP({ email, otp, type }, ctx) {
          if ((type !== "sign-in" && type !== "change-email") || isFixtureEmail(email)) return;
          if (type === "sign-in" && fixtureOnly) return;
          if (!options.sendEmail) {
            if (ctx?.context) otpSendFailures.add(ctx.context);
            throw new APIError("SERVICE_UNAVAILABLE", { message: "Email sign-in unavailable" });
          }
          if (type === "sign-in") {
            const user = await findUser(email);
            if (user ? (await webAccount(user.id))?.disabled : !(await signupAllowed(email))) {
              await ctx?.context.internalAdapter
                .deleteVerificationByIdentifier(`sign-in-otp-${email.toLowerCase()}`)
                .catch(() => {});
              return;
            }
          }
          try { await options.sendEmail({ email, otp }); }
          catch {
            if (type === "sign-in") {
              await ctx?.context.internalAdapter
                .deleteVerificationByIdentifier(`sign-in-otp-${email.toLowerCase()}`)
                .catch(() => {});
            }
            if (ctx?.context) otpSendFailures.add(ctx.context);
            throw new APIError("SERVICE_UNAVAILABLE", { message: "Email sign-in unavailable" });
          }
        },
      }),
      passkey({
        rpName: "Bosun relay", rpID: url.hostname,
        origin: webOrigins.length > 0 ? [options.origin, ...webOrigins] : options.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      }),
    ],
  });

  const prepare = async () => {
    if (pg) return pg.init();
    const { db } = sqlite!;
    // Keep the original SQLite table creation and upgrades for existing development databases.
    await (await getMigrations({ ...auth.options, database: db })).runMigrations();
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS relay_admin (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), userId TEXT NOT NULL)");
      db.run("CREATE TABLE IF NOT EXISTS relay_invites (email TEXT PRIMARY KEY NOT NULL)");
      db.run("CREATE TABLE IF NOT EXISTS relay_join_announcements (rv TEXT PRIMARY KEY NOT NULL, account TEXT NOT NULL, at INTEGER NOT NULL)");
      db.run("CREATE INDEX IF NOT EXISTS relay_join_announcements_account ON relay_join_announcements (account, at)");
      db.run("CREATE INDEX IF NOT EXISTS relay_join_announcements_at ON relay_join_announcements (at)");
      db.run(`CREATE TABLE IF NOT EXISTS account_key_vaults (
        account TEXT NOT NULL, slot TEXT NOT NULL, generation INTEGER NOT NULL,
        envelope TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (account, slot)
      )`);
      db.run("CREATE INDEX IF NOT EXISTS account_key_vaults_account ON account_key_vaults (account)");
      db.run('INSERT OR IGNORE INTO relay_admin SELECT 1, id FROM "user" ORDER BY rowid LIMIT 1');
      // The insert and first-admin assignment are atomic, including concurrent sign-ups through different providers.
      const guard = {
        open: "0",
        closed: "1",
        invite: "(NEW.emailVerified != 1 OR NOT EXISTS (SELECT 1 FROM relay_invites WHERE email = lower(NEW.email)))",
      }[registration];
      db.run("CREATE TEMP TABLE IF NOT EXISTS relay_bootstrap_policy (email TEXT PRIMARY KEY NOT NULL)");
      db.run("DELETE FROM relay_bootstrap_policy");
      if (bootstrapEmail !== undefined) {
        db.query("INSERT INTO relay_bootstrap_policy (email) VALUES (?)").run(bootstrapEmail);
      }
      db.run(`CREATE TEMP TRIGGER relay_user_registration BEFORE INSERT ON "user"
        WHEN (EXISTS (SELECT 1 FROM relay_admin) AND ${guard})
          OR (NOT EXISTS (SELECT 1 FROM relay_admin) AND (
            NEW.emailVerified != 1
            OR (EXISTS (SELECT 1 FROM relay_bootstrap_policy)
              AND NOT EXISTS (SELECT 1 FROM relay_bootstrap_policy WHERE email = lower(NEW.email)))
          ))
        BEGIN SELECT RAISE(ABORT, 'Registration unavailable'); END`);
      db.run(`CREATE TEMP TRIGGER relay_first_admin AFTER INSERT ON "user"
        BEGIN INSERT OR IGNORE INTO relay_admin VALUES (1, NEW.id); END`);
      // A concurrent disable can occur between Better Auth's async hook and the adapter insert.
      db.run(`CREATE TEMP TRIGGER relay_disabled_session BEFORE INSERT ON "session"
        WHEN EXISTS (SELECT 1 FROM relay_accounts WHERE userId = NEW.userId AND disabled = 1)
        BEGIN SELECT RAISE(ABORT, 'Account disabled'); END`);
    })();
  };
  let ready = prepare();
  ready.catch(() => {});
  /** Prepares the database again: another API may have changed the policy that is stored there, or the first try failed. */
  const prepareAgain = () => ready = prepare();

  async function smallJson(req: Request, contentType = "application/json", limit = MAX_GENESIS): Promise<{ text: string } | "too_large" | "invalid"> {
    if (req.headers.get("Content-Type")?.split(";")[0] !== contentType || !req.body) return "invalid";
    const bytes = new Uint8Array(limit);
    const reader = req.body.getReader();
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return "too_large";
      }
      bytes.set(value, size);
      size += value.length;
    }
    try { return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size)) }; }
    catch { return "invalid"; }
  }

  async function createAccount(req: Request, user: { id: string; email: string; emailVerified: boolean }, reset?: { old: string; session: string }): Promise<Response> {
    if (req.headers.get("Content-Type")?.split(";")[0] !== "application/json") return reject("expected_json", 415);
    if (!req.body) return reject("invalid", 400);
    const body = await smallJson(req);
    if (body === "too_large") return reject("invalid", 413);
    if (body === "invalid") return reject("bad_genesis", 400);
    const { text } = body;
    let genesis;
    try {
      genesis = validated(text, JSON.parse(text), parseDevice).env;
      if (genesis.seq !== 1) return reject("bad_genesis", 400);
      DeviceList.verify([genesis], { account: genesis.account });
    } catch { return reject("bad_genesis", 400); }
    const { account: accountId } = genesis;
    if (reset && reset.old === accountId) return reject("bad_genesis", 400);
    const hash = entryHash(genesis);
    if (pg) {
      const outcome = await pg.createAccount({
        accountId, userId: user.id, email: user.email, emailVerified: user.emailVerified,
        envelope: text, hash, now: services.now(), ...(reset && { reset }),
      });
      if (outcome === "created") return json({ accountId }, 201);
      if (outcome === "duplicate") return json({ accountId });
      return reject(outcome, outcome === "account_exists" || outcome === "account_changed" ? 409 : 403);
    }
    const { db } = sqlite!;
    return db.transaction(() => {
      const existing = db.query<RelayAccount, [string]>("SELECT * FROM relay_accounts WHERE userId = ?").get(user.id);
      if (reset) {
        if (!existing || existing.disabled || existing.accountId !== reset.old) return reject("account_changed", 409);
        if (relayAccount(sqlite!, accountId) || sqlite!.devHead(accountId)) return reject("account_exists", 409);
        const proof = db.query(`SELECT 1 FROM verification v JOIN session s ON s.id = ?
          WHERE s.userId = ? AND v.identifier = ? AND v.value = ? AND v.expiresAt > ?`)
          .get(reset.session, user.id, "bosun:email-reset:" + reset.session, JSON.stringify([reset.old, user.email.toLowerCase()]), new Date().toISOString());
        if (!proof) return reject("reauth_required", 403);
        db.query("UPDATE relay_accounts SET disabled = 1, userId = ? WHERE accountId = ?").run("retired:" + reset.old, reset.old);
        db.query("DELETE FROM session WHERE userId = ? AND id <> ?").run(user.id, reset.session);
      } else if (existing) {
        if (existing.disabled) return reject("disabled", 403);
        const stored = existing.accountId === accountId ? sqlite!.devEntries(accountId, 0, 1) : null;
        if (stored) {
          for (const row of stored) {
            if (row.seq === 1 && row.envelope === text) return json({ accountId });
          }
        }
        return reject("account_exists", 409);
      }
      const admin = db.query("SELECT 1 FROM relay_admin WHERE userId = ?").get(user.id);
      const invited = registration === "invite" && user.emailVerified &&
        db.query("SELECT 1 FROM relay_invites WHERE email = ?").get(user.email.toLowerCase());
      if (!reset && !admin && registration !== "open" && !invited) {
        return reject("registration_unavailable", 403);
      }
      if (relayAccount(sqlite!, accountId)) return reject("account_exists", 409);
      if (sqlite!.devHead(accountId)) return reject("account_exists", 409);
      sqlite!.devAppend(accountId, 1, hash, text, services.now());
      db.query("INSERT INTO relay_accounts (accountId, userId, createdAt, quota) VALUES (?, ?, ?, ?)").run(accountId, user.id, services.now(), existing?.quota ?? null);
      return json({ accountId }, 201);
    }).immediate();
  }

  const claimAnnouncement = sqlite?.db.transaction((account: string, rv: string, at: number) => {
    const { db } = sqlite;
    db.query("DELETE FROM relay_join_announcements WHERE at <= ?").run(at - 3_600_000);
    if (db.query("SELECT 1 FROM relay_join_announcements WHERE rv = ?").get(rv)) return "rv_busy" as const;
    const count = db.query<{ count: number }, [string]>(
      "SELECT count(*) AS count FROM relay_join_announcements WHERE account = ?").get(account)!.count;
    if (count >= 5) return "rate_limit" as const;
    db.query("INSERT INTO relay_join_announcements VALUES (?, ?, ?)").run(rv, account, at);
  });

  const machineAuth = machineSignIn(services.now, cluster);
  const loginRequests = budget("login-request", { perSecond: 40, burst: 80 }, { perSecond: 2, burst: 32 });
  const loginUsers = budget("login-user", { perSecond: 30, burst: 60 }, { perSecond: 1, burst: 24 });
  const loginMail = budget("login-mail", { perSecond: 10, burst: 40 }, { perSecond: 1 / 60, burst: 1 });
  const loginActors = new InProcessActorHost();
  const otpCooldown = cluster ? sharedOtpCooldown(cluster) : localOtpCooldown(services.now);
  let lastPruned = 0;
  const emailEnabled = (email: string) => isFixtureEmail(email) || !!options.sendEmail;

  const otpCooldownResponse = (retryAfter: number) => Response.json(
    { error: "rate_limit", code: "OTP_COOLDOWN", retryAfter },
    { status: 429, headers: { ...noStore, "Retry-After": String(retryAfter) } },
  );

  async function readBoundedBody(req: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | "too_large" | null> {
    if (!req.body) return null;
    const bytes = new Uint8Array(new ArrayBuffer(limit));
    const reader = req.body.getReader();
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return "too_large";
      }
      bytes.set(value, size);
      size += value.length;
    }
    return bytes.subarray(0, size);
  }

  async function handleEmailOtpSend(req: Request, headers: Headers): Promise<Response> {
    const contentType = req.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json" || !req.body) {
      return auth.handler(new Request(req, { headers }));
    }
    const rawBytes = await readBoundedBody(req, MAX_GENESIS);
    if (rawBytes === "too_large") return reject("invalid", 413);
    if (rawBytes === null) return auth.handler(new Request(req, { headers }));

    const forward = () => auth.handler(new Request(req.url, { method: req.method, headers, body: rawBytes }));
    let parsed: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
      parsed = JSON.parse(text);
    } catch {
      return forward();
    }

    const bodyObj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
    const rawEmail = typeof bodyObj?.email === "string" ? bodyObj.email : "";
    const type = bodyObj?.type;
    const normalizedEmail = rawEmail.trim().toLowerCase();
    if (!normalizedEmail || (type !== "sign-in" && type !== "change-email")) {
      return forward();
    }

    const result = await otpCooldown.run(type, normalizedEmail, forward);
    return result instanceof Response ? result : otpCooldownResponse(result.retryAfter);
  }

  function charge(budget: MessageBudget | SharedBudget, key: string | undefined): Awaitable<boolean> {
    if (budget instanceof SharedBudget) return budget.take(key);
    const at = performance.now();
    if (at - lastPruned >= 60_000) {
      lastPruned = at;
      for (const limiter of [loginRequests, loginUsers, loginMail]) if (limiter instanceof MessageBudget) limiter.prune(at);
    }
    return budget.take(key, at);
  }
  const throttled = (seconds: number) => Response.json({ error: "rate_limit" }, {
    status: 429, headers: { ...noStore, "Retry-After": String(seconds) },
  });
  const empty = () => new Response(null, { status: 204, headers: noStore });
  const locked = <T>(account: string, fn: () => Promise<T>) =>
    services.withAccount ? services.withAccount(account, fn) : loginActors.run(account, fn);
  const fresh = (session: { createdAt: Date }) => {
    const age = Date.now() - new Date(session.createdAt).getTime();
    return age >= 0 && age <= LOGIN_FRESH_SECONDS * 1000;
  };
  const loginSession = (headers: Headers) => auth.api.getSession({
    headers, query: { disableCookieCache: true, disableRefresh: true },
  });
  /** Forward protocol cookies only. Auth plugin response bodies can contain session tokens. */
  function loginCookies(response: Response, body?: unknown) {
    const headers = new Headers(noStore);
    for (const cookie of response.headers.getSetCookie()) {
      if (/^(?:__Secure-)?better-auth\.(?:session_token|better-auth-passkey)=/.test(cookie)) headers.append("Set-Cookie", cookie);
    }
    return body === undefined ? new Response(null, { status: 204, headers }) : Response.json(body, { headers });
  }
  async function loginPluginFailure(response: Response, defaultCode: string) {
    if (response.status === 429) return throttled(60);
    if (response.status >= 500) return reject("unavailable", 503);
    const body = await response.json().catch(() => null) as { code?: string; message?: string } | null;
    if (body?.code === "OTP_EXPIRED") return reject("expired_code", 400);
    if (body?.code === "TOO_MANY_ATTEMPTS") return throttled(60);
    if (body?.message === "Email already in use") return reject("email_in_use", 409);
    return reject(defaultCode, 400);
  }
  async function loginCookieFor(response: Response, userId: string, invalid: string) {
    if (!response.ok) return loginPluginFailure(response, invalid);
    const result = await response.json().catch(() => null) as { user?: { id?: string } } | null;
    return result?.user?.id === userId ? loginCookies(response) : reject(invalid, 400);
  }
  async function loginMethods(req: Request, path: string, clientIp: string): Promise<Response> {
    const op = path.slice(LOGIN_METHODS_PATH.length);
    const read = op === "" && req.method === "GET";
    const beginRegistration = op === "/passkeys/begin" && req.method === "GET";
    if (!read && !beginRegistration && req.method !== "POST") return reject("not_found", 404);
    if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
    if (!await charge(loginRequests, clientIp || undefined)) return throttled(2);
    const headers = new Headers({ Origin: options.origin });
    const cookies = req.headers.get("Cookie");
    if (cookies) headers.set("Cookie", cookies);
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      const limit = op === "/passkeys/finish" || op === "/reauth/passkey/finish" ? 32 * 1024 : MAX_GENESIS;
      const payload = await smallJson(req, "application/json", limit);
      if (typeof payload !== "object") return reject("invalid", payload === "too_large" ? 413 : 400);
      try {
        const raw: unknown = JSON.parse(payload.text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("invalid", 400);
        body = raw as Record<string, unknown>;
      } catch { return reject("invalid", 400); }
    }
    const exact = (...fields: string[]) => Object.keys(body).length === fields.length && fields.every(field => Object.hasOwn(body, field));
    const otp = typeof body.otp === "string" && /^\d{6}$/.test(body.otp) ? body.otp : undefined;
    const email = typeof body.email === "string" && body.email.length <= 254 && VALID_EMAIL.test(body.email)
      ? body.email.toLowerCase() : undefined;
    if (op === "/reauth/passkey/begin" || op === "/reauth/passkey/finish") {
      const scope = body.account;
      if (!isAccountId(scope)) return reject("invalid", 400);
      if (!await charge(loginUsers, "reauth:" + scope)) return throttled(2);
      const { adapter } = await auth.$context;
      if (op.endsWith("/begin")) {
        if (!(exact("account") || (exact("account", "email") && email))) return reject("invalid", 400);
        headers.delete("Cookie");
        const response = await auth.api.generatePasskeyAuthenticationOptions({ headers, asResponse: true });
        if (!response.ok) return loginPluginFailure(response, "invalid_passkey");
        const requestOptions = await response.json() as { allowCredentials?: { id: string; type: "public-key" }[] };
        // Identified users can still use registrations made before resident keys were required.
        // Send opaque credential IDs only when both the bound account and the current email match.
        const owner = email && await findUser(email);
        const bound = owner && await webAccount(owner.id);
        if (owner && bound && !bound.disabled && bound.accountId === scope) {
          const rows = await adapter.findMany<{ credentialID: string }>({
            model: "passkey", where: [{ field: "userId", value: owner.id }], limit: 128,
          });
          requestOptions.allowCredentials = rows.map(row => ({ id: row.credentialID, type: "public-key" }));
        }
        return loginCookies(response, requestOptions);
      }
      const assertion = body.response as { id?: unknown } | null;
      if (!exact("account", "response") || typeof assertion?.id !== "string" || !/^[a-zA-Z0-9_-]{1,1400}$/.test(assertion.id)) {
        return reject("invalid", 400);
      }
      const credentialID = assertion.id;
      return locked(scope, async () => {
        const bound = await relayAccount(store, scope);
        if (!bound || bound.disabled || !await adapter.findOne({
          model: "passkey", where: [{ field: "userId", value: bound.userId }, { field: "credentialID", value: credentialID }],
        })) return reject("invalid_passkey", 400);
        headers.set("Content-Type", "application/json");
        if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
        const response = await auth.handler(new Request(options.origin + "/api/auth/passkey/verify-authentication", {
          method: "POST", headers, body: JSON.stringify({ response: assertion }),
        }));
        return loginCookieFor(response, bound.userId, "invalid_passkey");
      });
    }
    if (op === "/reauth/email/begin" || op === "/reauth/email/finish") {
      const begin = op.endsWith("/begin");
      if (!email || !isAccountId(body.account) || !(begin ? exact("email", "account") : exact("email", "account", "otp") && otp)) {
        return reject("invalid", 400);
      }
      const scope = body.account;
      if (!await charge(loginUsers, "reauth:" + scope)) return throttled(2);
      if (begin && !await charge(loginMail, "reauth:" + scope)) return throttled(60);
      return locked(body.account, async () => {
        const owner = await findUser(email);
        const account = owner && await webAccount(owner.id);
        if (!account || account.disabled || account.accountId !== scope || !emailEnabled(email)) {
          return begin ? empty() : reject("invalid_code", 400);
        }
        if (isTester(email)) return reject(testerReauthError, 400);
        if (begin) {
          const response = await auth.api.sendVerificationOTP({ headers, body: { type: "sign-in", email }, asResponse: true });
          return response.ok ? empty() : loginPluginFailure(response, "unavailable");
        }
        const response = await auth.api.signInEmailOTP({ headers, body: { email, otp: otp! }, asResponse: true });
        return loginCookieFor(response, account.userId, "invalid_code");
      });
    }
    const current = await loginSession(headers);
    if (!current) return reject("unauthorized", 401);
    const bound = await webAccount(current.user.id);
    if (!bound || bound.disabled) return reject(bound?.disabled ? "disabled" : "forbidden", 403);
    if (!await charge(loginUsers, bound.accountId)) return throttled(2);
    if (!read && isTester(current.user.email)) return reject(testerReauthError, 403);
    if (!read && !fresh(current.session)) return reject("reauth_required", 403);

    return locked(bound.accountId, async () => {
      const session = await loginSession(headers);
      if (!session) return reject("unauthorized", 401);
      const account = await webAccount(session.user.id);
      if (!account || account.accountId !== bound.accountId || account.disabled) return reject("forbidden", 403);
      if (!read && isTester(session.user.email)) return reject(testerReauthError, 403);
      if (!read && !fresh(session.session)) return reject("reauth_required", 403);
      const { user } = session;
      const { adapter } = await auth.$context;
      type PasskeyRow = { id: string; name?: string | null; createdAt?: Date | string | null };
      type SocialRow = { id: string; createdAt: Date | string };
      const owner = { field: "userId", value: user.id };
      const verifiedEmail = !!user.emailVerified && emailEnabled(user.email);
      const passkeys = () => adapter.findMany<PasskeyRow>({ model: "passkey", where: [owner], limit: 128 });
      const social = (id: SocialProvider) =>
        adapter.findMany<SocialRow>({ model: "account", where: [owner, { field: "providerId", value: id }], limit: 128 });
      const date = (value?: Date | string | null) => value ? new Date(value).getTime() : null;
      const snapshot = async (address = user.email, verified = user.emailVerified) => {
        const [keys, github, google] = await Promise.all([passkeys(), social("github"), social("google")]);
        const links = (rows: SocialRow[], enabled: boolean) => rows.map(link => ({ id: link.id, linkedAt: date(link.createdAt), canSignIn: enabled }));
        return {
          account: bound.accountId,
          name: user.name?.trim() || null,
          email: { address, verified, canSignIn: verified && emailEnabled(address), canChange: !isTester(address) && !!(options.sendEmail || options.stagingFixedOtp) },
          passkeys: keys.map(key => ({ id: key.id, name: key.name ?? null, createdAt: date(key.createdAt) })),
          github: links(github, !!options.github),
          google: links(google, !!options.google),
          canLink: { github: !!options.github, google: !!options.google },
        };
      };
      if (read) return json(await snapshot());
      if (beginRegistration) {
        if ((await passkeys()).length >= 128) return reject("method_limit", 409);
        const response = await auth.api.generatePasskeyRegistrationOptions({ headers, asResponse: true });
        return response.ok ? loginCookies(response, await response.json()) : loginPluginFailure(response, "invalid_passkey");
      }
      if (op === "/passkeys/finish") {
        if (!(exact("response") || exact("response", "name")) || !body.response || typeof body.response !== "object" ||
            (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 64))) return reject("invalid", 400);
        if ((await passkeys()).length >= 128) return reject("method_limit", 409);
        const response = await auth.api.verifyPasskeyRegistration({
          headers, body: { response: body.response, ...(typeof body.name === "string" && { name: body.name }) }, asResponse: true,
        });
        return response.ok ? json(await snapshot()) : loginPluginFailure(response, "invalid_passkey");
      }
      if (op === "/github/link" || op === "/google/link") {
        if (!exact()) return reject("invalid", 400);
        const provider = op === "/google/link" ? "google" : "github";
        if (!options[provider]) return reject("unavailable", 503);
        const started = await startLink(headers, user, provider, clientIp, webPageOf(req));
        return started ? json({ url: started }) : reject("unavailable", 503);
      }
      if (op === "/passkeys/delete" || op === "/github/unlink" || op === "/google/unlink") {
        if (!exact("id") || typeof body.id !== "string" || !body.id || body.id.length > 128) return reject("invalid", 400);
        const key = op === "/passkeys/delete";
        const socialId = op === "/google/unlink" ? "google" : "github";
        const model = key ? "passkey" : "account";
        const socialProvider = { field: "providerId", value: socialId };
        const scope = key ? [owner] : [owner, socialProvider];
        const where = [...scope, { field: "id", value: body.id }];
        if (!await adapter.findOne({ model, where })) return reject("not_found", 404);
        const hasOther = (queryModel: string, queryScope: Where[]) => adapter.findOne({ model: queryModel, where: queryScope });
        const other = verifiedEmail || (key
          ? await hasOther("passkey", [...scope, { field: "id", operator: "ne", value: body.id }]) ||
            (!!options.github && (await social("github")).length > 0) ||
            (!!options.google && (await social("google")).length > 0)
          : (await passkeys()).length > 0 ||
            (socialId === "github"
              ? (!!options.github && await hasOther("account", [...scope, { field: "id", operator: "ne", value: body.id }])) ||
                (!!options.google && (await social("google")).length > 0)
              : (!!options.google && await hasOther("account", [...scope, { field: "id", operator: "ne", value: body.id }])) ||
                (!!options.github && (await social("github")).length > 0)));
        if (!other) return reject("last_method", 409);
        await adapter.delete({ model, where });
        if (!key) {
          const now = new Date();
          await adapter.create({ model: "verification", data: {
            identifier: unlinkedId(user.id, socialId), value: "1", expiresAt: new Date(now.getTime() + UNLINK_FOREVER_MS), createdAt: now, updatedAt: now,
          } });
        }
        return json(await snapshot());
      }
      if (op === "/email/begin" || op === "/email/finish") {
        const begin = op.endsWith("/begin");
        if (!email || !(begin ? exact("email") : exact("email", "otp") && otp) || email === user.email) return reject("invalid", 400);
        // Apply identical destination handling for ordinary and named addresses. Delivery to named addresses
        // is suppressed. The built-in fixtures stay in their original email-change group.
        if (isBuiltInFixture(user.email) !== isBuiltInFixture(email)) return reject("forbidden", 403);
        if (!isBuiltInFixture(email) && !options.sendEmail) return reject("unavailable", 503);
        if (begin && (!await charge(loginMail, "change:" + bound.accountId) || !await charge(loginMail, "destination:" + email))) {
          return throttled(60);
        }
        const response = begin
          ? await auth.api.requestEmailChangeEmailOTP({ headers, body: { newEmail: email }, asResponse: true })
          : await auth.api.changeEmailEmailOTP({
            // Exercise the same Better Auth challenge checks, with a value that cannot match an undelivered code.
            headers, body: { newEmail: email, otp: isTester(email) ? "" : otp! }, asResponse: true,
          });
        if (!response.ok) return loginPluginFailure(response, "invalid_code");
        return begin ? empty() : loginCookies(response, await snapshot(email, true));
      }
      return reject("not_found", 404);
    });
  }

  /**
   * Linking GitHub or Google to the account that is signed in. Better Auth ties the attempt to a cookie of the browser that goes through
   * it, but the desktop app asks from outside a browser, so the attempt waits here behind a one-use ticket that the browser opens.
   */
  const LINK_TICKET_MS = 5 * 60_000;
  const linkTicketId = (ticket: string) => `bosun:social-link:${b64u(sha256(utf8.encode("bosun/social-link/v1"), utf8.encode(ticket)))}`;
  interface LinkAttempt { userId: string; email: string; provider: SocialProvider; url: string; cookies: string[]; web?: string }

  /** The web page that asks. Only a browser sends `Sec-Fetch-Site`; the apps ask from outside one. */
  function webPageOf(req: Request): string | undefined {
    const origin = req.headers.get("Origin") ?? "";
    return req.headers.has("Sec-Fetch-Site") && /^https?:/.test(origin) && allowedOrigins.has(origin) ? origin : undefined;
  }
  /** Where "返回 Bosun" leads: back to the web page, or into the app. */
  const linkReturn = (web: string | null | undefined) => (web && /^https?:/.test(web) && allowedOrigins.has(web) ? `${web}/` : "bosun://auth/callback");

  async function startLink(session: Headers, user: { id: string; email: string }, provider: SocialProvider, clientIp: string, web?: string): Promise<string | null> {
    const headers = new Headers(session);
    headers.set("Content-Type", "application/json");
    if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
    const page = `${options.origin}/v0/auth/oauth/linked?provider=${provider}${web ? `&web=${encodeURIComponent(web)}` : ""}`;
    const response = await auth.handler(new Request(options.origin + "/api/auth/link-social", {
      method: "POST", headers, body: JSON.stringify({ provider, callbackURL: page, errorCallbackURL: page, disableRedirect: true }),
    }));
    const body = response.ok ? await response.json().catch(() => null) as { url?: unknown } | null : null;
    if (typeof body?.url !== "string") return null;
    const attempt: LinkAttempt = {
      userId: user.id, email: user.email, provider, url: body.url, ...(web && { web }),
      cookies: response.headers.getSetCookie().filter(cookie => /^(?:__Secure-)?better-auth\.state=/.test(cookie)),
    };
    const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const now = new Date();
    const { adapter } = await auth.$context;
    await adapter.create({ model: "verification", data: {
      identifier: linkTicketId(ticket), value: JSON.stringify(attempt), expiresAt: new Date(now.getTime() + LINK_TICKET_MS), createdAt: now, updatedAt: now,
    } });
    return `${options.origin}/v0/auth/oauth/link?ticket=${ticket}`;
  }

  /** Asks whose account this is before going on: whoever opens somebody else's link must not tie their GitHub to that account. */
  async function handleLink(req: Request, clientIp: string): Promise<Response> {
    const gone = (expired = false) => oauthPage({
      result: "failed", title: expired ? "关联链接已过期" : "关联没有开始", link: "bosun://auth/callback",
      detail: expired ? "这个链接 5 分钟内有效，请回到 Bosun 重试。" : "这个链接已经失效，请回到 Bosun 重试。",
    });
    if (options.rateLimit !== false && !charge(loginRequests, clientIp || undefined)) return throttled(2);
    let params = new URL(req.url).searchParams;
    if (req.method === "POST") {
      if (req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
      const body = await smallJson(req, "application/x-www-form-urlencoded", 1024);
      if (typeof body !== "object") return reject("invalid", body === "too_large" ? 413 : 400);
      params = new URLSearchParams(body.text);
    }
    const ticket = params.get("ticket") ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return gone();
    const { adapter } = await auth.$context;
    const where: Where[] = [{ field: "identifier", value: linkTicketId(ticket) }];
    const row = await adapter.findOne<{ value: string; expiresAt: Date | string }>({ model: "verification", where });
    if (!row) return gone();
    if (new Date(row.expiresAt).getTime() <= Date.now()) return gone(true);
    const attempt = JSON.parse(row.value) as LinkAttempt;
    const name = SOCIAL_NAMES[attempt.provider];
    if (req.method === "GET" && (await loginSession(req.headers))?.user.id !== attempt.userId) {
      return oauthPage({
        title: `关联 ${name}`, detail: `之后可以用 ${name} 登录这个 Bosun 账号。如果不是你本人发起的，请取消。`,
        confirm: { email: attempt.email, action: "/v0/auth/oauth/link", field: "ticket", value: ticket, label: `继续前往 ${name}`, next: new URL(attempt.url).origin },
      });
    }
    await adapter.deleteMany({ model: "verification", where });
    if (req.method === "POST" && params.get("decision") !== "allow") {
      return oauthPage({ result: "failed", title: "没有关联", detail: "已取消，这个页面可以关掉了。", link: linkReturn(attempt.web) });
    }
    const headers = new Headers({ ...noStore, Location: attempt.url, "Referrer-Policy": "no-referrer" });
    for (const cookie of attempt.cookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 303, headers });
  }

  function linkedPage(params: URLSearchParams): Response {
    const name = params.get("provider") === "google" ? "Google" : "GitHub";
    const error = params.get("error");
    const link = linkReturn(params.get("web"));
    if (!error) return oauthPage({ result: "done", title: `已关联 ${name}`, detail: "请回到 Bosun，这个页面可以关掉了。", link });
    return oauthPage({
      result: "failed", title: `没有关联 ${name}`, link,
      detail: error === "account_already_linked_to_different_user" ? `这个 ${name} 账号已经属于另一个 Bosun 账号。`
        : error === "access_denied" ? `你在 ${name} 上取消了授权。`
        : error === STALE_STATE ? "这个页面已过期。它等得太久，或者你后来又打开了一个登录页面。请回到 Bosun 重试。" : "授权没有完成，请回到 Bosun 重试。",
    });
  }

  async function announce(req: Request, userId: string, scoped?: { device: string; account: string; token: string }): Promise<Response> {
    if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
    let notice: JoinAnnouncement;
    try {
      const body = await smallJson(req);
      const raw = typeof body === "object" && JSON.parse(body.text);
      if (!raw || Array.isArray(raw) || Object.keys(raw).length !== 6 ||
          raw.v !== 0 || raw.t !== "join_announce" || (raw.role !== "client" && raw.role !== "machine") ||
          typeof raw.rv !== "string" || raw.rv.length !== 22 || b64u(fromB64u(raw.rv)) !== raw.rv ||
          !isDeviceId(raw.device) || !Number.isSafeInteger(raw.expiresAt)) return reject("invalid", 400);
      const { rv, device, role, expiresAt } = raw;
      notice = { v: 0, t: "join_announce", rv, device, role, expiresAt };
    } catch { return reject("invalid", 400); }
    // Recheck the binding after the asynchronous body read.
    const account = await webAccount(userId);
    if (!account) return reject("forbidden", 403);
    if (account.disabled) return reject("disabled", 403);
    if (scoped && (scoped.account !== account.accountId || scoped.device !== notice.device || notice.role !== "machine")) {
      return reject("forbidden", 403);
    }
    const known = (await services.listOf(account.accountId)).entries.find(entry => entry.op === "add" && entry.device === notice.device);
    if (known?.op === "add" && known.role !== notice.role) return reject("invalid", 400);
    if (scoped) {
      const reserved = await machineAuth.reserve(scoped.token);
      if (reserved === "invalid") return reject("unauthorized", 401);
      if (reserved === "in_flight") return reject("rate_limit", 429);
    }
    const claim = () => pg ? pg.claimAnnouncement(account.accountId, notice.rv, services.now())
      : claimAnnouncement!.immediate(account.accountId, notice.rv, services.now());
    let code: Claim | "expired" | "no_sponsor";
    try {
      code = await services.announce(account.accountId, notice, claim);
    } catch (error) {
      if (scoped) await machineAuth.release(scoped.token);
      throw error;
    }
    if (scoped) {
      if (code === "no_sponsor" || code === "rate_limit") await machineAuth.release(scoped.token);
      else await machineAuth.consume(scoped.token);
    }
    if (code) return reject(code, code === "expired" ? 410 : code === "rate_limit" ? 429 : 409);
    return new Response(null, { status: 204, headers: noStore });
  }

  const vaultReads = new Map<string, number[]>();
  const sharedVaultReads = cluster?.window("vault-read", 10, 3_600_000);
  const deviceAuthNonces = new Map<string, number>();
  const VAULT_MAX_READS_HOUR = 10;
  const VAULT_HOUR_MS = 3_600_000;
  const DEVICE_AUTH_WINDOW_MS = 300_000;
  const MAX_DEVICE_AUTH_NONCES = 8_192;
  const MAX_VAULTS_PER_ACCOUNT = 16;

  async function listVaultRows(accountId: string): Promise<Array<{ slot: string; generation: number; envelope: string; updatedAt: number }>> {
    if (pg) return pg.listVaults(accountId);
    return sqlite!.db.query<{ slot: string; generation: number; envelope: string; updated_at: number }, [string]>(
      "SELECT slot, generation, envelope, updated_at FROM account_key_vaults WHERE account = ? ORDER BY slot",
    ).all(accountId).map(row => ({ slot: row.slot, generation: row.generation, envelope: row.envelope, updatedAt: row.updated_at }));
  }

  async function vaultSummaries(accountId: string): Promise<RecoveryVaultSummary[]> {
    const [rows, list] = await Promise.all([listVaultRows(accountId), services.listOf(accountId)]);
    const summaries: RecoveryVaultSummary[] = [];
    for (const row of rows) {
      if (row.generation !== list.recoveryGeneration) continue;
      try {
        const parsed = parseRecoveryVaultEnvelope(JSON.parse(row.envelope));
        if (parsed.generation !== list.recoveryGeneration) continue;
        summaries.push({
          slot: row.slot, generation: row.generation, rev: parsed.rev, updatedAt: row.updatedAt,
          ...(parsed.kdf.alg === "webauthn-prf-hkdf" && { credentialId: parsed.kdf.credentialId }),
        });
      } catch { /* Ignore corrupted legacy rows. */ }
    }
    return summaries;
  }

  async function getVaultRow(accountId: string, slot: string) {
    if (pg) return pg.getVault(accountId, slot);
    const row = sqlite!.db.query<{ slot: string; generation: number; envelope: string; updated_at: number }, [string, string]>(
      "SELECT slot, generation, envelope, updated_at FROM account_key_vaults WHERE account = ? AND slot = ?",
    ).get(accountId, slot);
    return row ? { slot: row.slot, generation: row.generation, envelope: row.envelope, updatedAt: row.updated_at } : null;
  }

  /** False if the slot no longer holds `prior`. */
  async function putVaultRow(accountId: string, slot: string, generation: number, envelope: string, updatedAt: number, prior: string | undefined) {
    if (pg) return pg.putVault(accountId, slot, generation, envelope, updatedAt, prior);
    sqlite!.db.query(
      "INSERT INTO account_key_vaults (account, slot, generation, envelope, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account, slot) DO UPDATE SET generation = excluded.generation, envelope = excluded.envelope, updated_at = excluded.updated_at",
    ).run(accountId, slot, generation, envelope, updatedAt);
    return true;
  }

  async function deleteVaultRow(accountId: string, slot?: string) {
    if (pg) return pg.deleteVault(accountId, slot);
    if (slot) sqlite!.db.query("DELETE FROM account_key_vaults WHERE account = ? AND slot = ?").run(accountId, slot);
    else sqlite!.db.query("DELETE FROM account_key_vaults WHERE account = ?").run(accountId);
  }

  async function pruneVaults(accountId: string, minGeneration: number) {
    if (pg) return pg.pruneVaults(accountId, minGeneration);
    sqlite!.db.query("DELETE FROM account_key_vaults WHERE account = ? AND generation < ?").run(accountId, minGeneration);
  }

  async function takeVaultRead(accountId: string): Promise<boolean> {
    if (sharedVaultReads) return await sharedVaultReads.take(accountId) === 0;
    const at = services.now();
    const cutoff = at - VAULT_HOUR_MS;
    if (vaultReads.size > 2_048) {
      for (const [k, list] of vaultReads) {
        const live = list.filter(ts => ts > cutoff);
        if (live.length === 0) vaultReads.delete(k);
        else vaultReads.set(k, live);
      }
    }
    const recent = (vaultReads.get(accountId) ?? []).filter(ts => ts > cutoff);
    if (recent.length >= VAULT_MAX_READS_HOUR) {
      vaultReads.set(accountId, recent);
      return false;
    }
    recent.push(at);
    vaultReads.set(accountId, recent);
    return true;
  }

  async function verifyDeviceHttpAuth(req: Request, path: string, rawBody: Uint8Array): Promise<{ account: string; device: string } | null> {
    const header = req.headers.get("Authorization");
    if (!header?.startsWith("Bosun-Device ")) return null;
    const parsed = parseDeviceHttpAuthHeader(header);
    if (!parsed) return null;
    const at = services.now();
    if (Math.abs(at - parsed.ts) > DEVICE_AUTH_WINDOW_MS) return null;
    const nonceKey = `${parsed.account}:${parsed.device}:${parsed.nonce}`;
    const account = await relayAccount(store, parsed.account);
    if (!account || account.disabled) return null;
    const list = await services.listOf(parsed.account);
    if (list.frozen || !list.isActive(parsed.device)) return null;
    const member = list.get(parsed.device);
    if (!member || member.role !== "client") return null;
    const digest = httpDeviceAuthDigest({
      origin: options.origin, method: req.method, path, account: parsed.account, device: parsed.device,
      ts: parsed.ts, nonce: parsed.nonce, bodySha256: b64u(sha256(rawBody)),
    });
    if (!ed25519Verify(member.sign, digest, fromB64u(parsed.sig))) return null;
    // Atomically check & reserve nonce after signature verification; expiry covers future-skewed timestamps.
    const nowAt = services.now();
    const nonceUntil = Math.max(nowAt, parsed.ts) + DEVICE_AUTH_WINDOW_MS;
    if (cluster) {
      return await claimNonce(cluster, "vault", nonceKey, nonceUntil - nowAt) ? { account: parsed.account, device: parsed.device } : null;
    }
    for (const [k, exp] of deviceAuthNonces) if (exp <= nowAt) deviceAuthNonces.delete(k);
    if (deviceAuthNonces.has(nonceKey)) return null;
    if (deviceAuthNonces.size >= MAX_DEVICE_AUTH_NONCES) {
      const oldest = deviceAuthNonces.keys().next().value;
      if (oldest !== undefined) deviceAuthNonces.delete(oldest);
    }
    deviceAuthNonces.set(nonceKey, nonceUntil);
    return { account: parsed.account, device: parsed.device };
  }

  async function handleVault(req: Request, path: string, clientIp: string): Promise<Response> {
    const prefix = "/v0/accounts/vault";
    let slot: string | undefined;
    if (path !== prefix) {
      try { slot = decodeURIComponent(path.slice(prefix.length + 1)); }
      catch { return reject("invalid", 400); }
    }
    if (slot !== undefined && !isRecoveryVaultSlot(slot)) return reject("invalid", 400);

    if (req.method === "GET") {
      if (!slot) {
        if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
        const header = req.headers.get("Authorization");
        if (!header?.startsWith("Bosun-Device ")) return reject("unauthorized", 401);
        const parsedHeader = parseDeviceHttpAuthHeader(header);
        if (!parsedHeader) return reject("unauthorized", 401);
        const accountId = parsedHeader.account;
        if (options.rateLimit !== false && !await charge(loginUsers, "vault:" + accountId)) return throttled(2);
        return locked(accountId, async () => {
          const verified = await verifyDeviceHttpAuth(req, path, new Uint8Array());
          if (!verified || verified.account !== accountId) return reject("unauthorized", 401);
          return json({ vaults: await vaultSummaries(verified.account) });
        });
      }
      if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
      const session = await loginSession(req.headers);
      if (!session) return reject("unauthorized", 401);
      const account = await webAccount(session.user.id);
      if (!account) return reject("not_found", 404);
      if (account.disabled) return reject("disabled", 403);
      if (options.rateLimit !== false && !await takeVaultRead(account.accountId)) return reject("rate_limit", 429);
      const [row, list] = await Promise.all([getVaultRow(account.accountId, slot), services.listOf(account.accountId)]);
      if (!row || row.generation !== list.recoveryGeneration) return reject("not_found", 404);
      return json({ envelope: JSON.parse(row.envelope), updatedAt: row.updatedAt });
    }

    if (req.method === "PUT") {
      if (!slot) return reject("invalid", 400);
      if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
      const body = await smallJson(req, "application/json", 8192);
      if (body === "too_large") return reject("invalid", 413);
      if (body === "invalid") return reject("invalid", 400);
      const rawBytes = new TextEncoder().encode(body.text);
      const deviceHeader = req.headers.get("Authorization")?.startsWith("Bosun-Device ");
      let accountId: string | undefined;
      let authenticatedDevice: string | undefined;
      if (deviceHeader) {
        const parsedHeader = parseDeviceHttpAuthHeader(req.headers.get("Authorization")!);
        if (!parsedHeader) return reject("unauthorized", 401);
        accountId = parsedHeader.account;
      } else {
        if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
        const session = await loginSession(req.headers);
        if (!session) return reject("unauthorized", 401);
        if (isTester(session.user.email)) return reject(testerReauthError, 403);
        const account = await webAccount(session.user.id);
        if (!account) return reject("forbidden", 403);
        if (account.disabled) return reject("disabled", 403);
        accountId = account.accountId;
      }
      if (options.rateLimit !== false && !await charge(loginUsers, "vault:" + accountId)) return throttled(2);
      let rawEnvelope: unknown;
      try { rawEnvelope = JSON.parse(body.text); } catch { return reject("invalid", 400); }
      return locked(accountId, async () => {
        if (deviceHeader) {
          const verified = await verifyDeviceHttpAuth(req, path, rawBytes);
          if (!verified || verified.account !== accountId) return reject("unauthorized", 401);
          authenticatedDevice = verified.device;
        }
        const list = await services.listOf(accountId);
        let envelope;
        try { envelope = verifyRecoveryVaultEnvelope(list, rawEnvelope); }
        catch { return reject("invalid", 400); }
        if (envelope.account !== accountId || envelope.slot !== slot) return reject("invalid", 400);
        if (authenticatedDevice && envelope.signer !== authenticatedDevice) return reject("forbidden", 403);
        if (envelope.generation !== list.recoveryGeneration) return reject("stale_recovery_generation", 409);
        const existing = await listVaultRows(accountId);
        const prior = existing.find(r => r.slot === slot);
        if (!prior && existing.length >= MAX_VAULTS_PER_ACCOUNT) return reject("vault_limit", 409);
        if (prior && prior.generation === envelope.generation) {
          try {
            const priorEnv = parseRecoveryVaultEnvelope(JSON.parse(prior.envelope));
            if (envelope.rev <= priorEnv.rev) return reject("stale_vault_rev", 409);
          } catch { /* Replace unreadable legacy row. */ }
        }
        const updatedAt = services.now();
        if (!await putVaultRow(accountId, slot, envelope.generation, JSON.stringify(envelope), updatedAt, prior?.envelope)) {
          return reject("stale_vault_rev", 409);
        }
        return json({ slot, generation: envelope.generation, rev: envelope.rev, updatedAt });
      });
    }

    if (req.method === "DELETE") {
      if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
      const header = req.headers.get("Authorization");
      if (!header?.startsWith("Bosun-Device ")) return reject("unauthorized", 401);
      const parsedHeader = parseDeviceHttpAuthHeader(header);
      if (!parsedHeader) return reject("unauthorized", 401);
      const accountId = parsedHeader.account;
      if (options.rateLimit !== false && !await charge(loginUsers, "vault:" + accountId)) return throttled(2);
      return locked(accountId, async () => {
        const verified = await verifyDeviceHttpAuth(req, path, new Uint8Array());
        if (!verified || verified.account !== accountId) return reject("unauthorized", 401);
        await deleteVaultRow(accountId, slot);
        return new Response(null, { status: 204, headers: noStore });
      });
    }

    return reject("method_not_allowed", 405);
  }

  /**
   * How an attempt hands its session back. A forwarded `/start` link must never sign the sender in as the person who opened it:
   * - `app`: released only for the one-time code, which the `bosun:` link hands to the app on this browser's own device.
   * - a number: the same, but the code goes to the desktop app listening on that loopback port.
   * - `ask`: older clients collect with the poll secret alone, which anyone may hold, so the person confirms first.
   * The web client needs none of this: it uses Better Auth's own redirect and keeps the session in the browser that signed in.
   */
  type OAuthReturn = "ask" | "app" | `${number}`;
  const oauthStartCookieName = (state: string) => `bosun_oauth_${state.slice(0, 16)}`;
  const oauthStartProof = (state: string, returns: string) =>
    createHmac("sha256", options.secret).update(`bosun/oauth-start/v2:${state}:${returns}`).digest("base64url");
  const oauthCookie = (state: string, value: string, maxAge: number) =>
    `${oauthStartCookieName(state)}=${value}; Path=/v0/auth/oauth; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  function oauthStartCookie(state: string, returns: OAuthReturn): string {
    return oauthCookie(state, `${returns}.${oauthStartProof(state, returns)}`, 600);
  }

  /**
   * Proves this browser went through `/start` for `state`, and says how that start wants its result. Without it, any signed-in
   * browser that opens a `/complete` link would hand its session to whoever holds the poll secret behind that link.
   */
  function startedHere(req: Request, state: string): OAuthReturn | null {
    const prefix = oauthStartCookieName(state) + "=";
    const given = (req.headers.get("Cookie") ?? "").split(";").map(c => c.trim()).find(c => c.startsWith(prefix))?.slice(prefix.length);
    const [returns = "", proof = ""] = (given ?? "").split(".");
    const expected = Buffer.from(oauthStartProof(state, returns));
    const actual = Buffer.from(proof);
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? returns as OAuthReturn : null;
  }

  const oauthSeeOther = (location: string, state: string) => {
    const headers = new Headers({ ...noStore, Location: location, "Referrer-Policy": "no-referrer" });
    headers.append("Set-Cookie", oauthCookie(state, "", 0));
    return new Response(null, { status: 303, headers });
  };

  async function handleNativeOAuthStart(req: Request, clientIp: string): Promise<Response> {
    if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
    const params = new URL(req.url).searchParams;
    const returns = params.get("return") ?? "ask";
    if (returns !== "ask" && returns !== "app" && !(/^[1-9]\d{3,4}$/.test(returns) && Number(returns) >= 1024 && Number(returns) <= 65535)) {
      return reject("invalid", 400);
    }
    // On a phone any installed app can listen on a port, and on Android it can also claim `bosun:`, so those starts confirm.
    // iOS names the app that receives a `bosun:` link before it opens the sheet.
    const agent = req.headers.get("User-Agent") ?? "";
    const phone = /iPhone|iPad|Android/.test(agent);
    const direct = returns === "app" ? !agent.includes("Android") : !phone;
    const provider = params.get("provider");
    const state = params.get("state") ?? "";
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return reject("invalid", 400);
    if (provider !== "github" && provider !== "google") return reject("invalid", 400);
    if ((provider === "github" && !options.github) || (provider === "google" && !options.google)) {
      return reject("unavailable", 404);
    }
    const callbackURL = `${options.origin}/v0/auth/oauth/complete?state=${encodeURIComponent(state)}`;
    const errorCallbackURL = `${options.origin}/v0/auth/oauth/complete?state=${encodeURIComponent(state)}&error=oauth_failed`;
    const headers = new Headers({ Origin: options.origin, "Content-Type": "application/json" });
    if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
    const socialResp = await auth.handler(new Request(options.origin + "/api/auth/sign-in/social", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider, callbackURL, errorCallbackURL, disableRedirect: true }),
    }));
    const outHeaders = new Headers(noStore);
    for (const cookie of socialResp.headers.getSetCookie()) outHeaders.append("Set-Cookie", cookie);
    let target = socialResp.headers.get("Location");
    if (!target) {
      const body = await socialResp.json().catch(() => null) as { url?: unknown } | null;
      if (typeof body?.url === "string") target = body.url;
    }
    if (!target) return reject("unavailable", 502);
    outHeaders.append("Set-Cookie", oauthStartCookie(state, direct ? returns as OAuthReturn : "ask"));
    outHeaders.set("Location", target);
    return new Response(null, { status: 302, headers: outHeaders });
  }

  async function handleNativeOAuthComplete(req: Request): Promise<Response> {
    const confirming = req.method === "POST";
    let params = new URL(req.url).searchParams;
    if (confirming) {
      if (req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
      const body = await smallJson(req, "application/x-www-form-urlencoded", 1024);
      if (typeof body !== "object") return reject("invalid", body === "too_large" ? 413 : 400);
      params = new URLSearchParams(body.text);
    }
    const state = params.get("state") ?? "";
    // Better Auth adds its own error after the one in `errorCallbackURL`.
    const err = confirming ? (params.get("decision") === "allow" ? null : "oauth_failed") : params.getAll("error").at(-1) ?? null;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return reject("invalid", 400);
    const returns = startedHere(req, state);
    if (!returns) {
      // Record nothing: this browser has no say over the attempt behind `state`.
      // Its cookie ends with the attempt, so this is an old page or another browser.
      return oauthPage({
        result: "failed", title: "登录链接已过期", detail: "登录链接 10 分钟内有效，而且只能在打开它的浏览器里用。请返回 Bosun 重新登录。",
        link: "bosun://auth/callback?error=expired", follow: true,
      });
    }
    const fail = async (error: string, title: string, detail: string) => {
      await nativeOAuth.fail(state, error);
      const link = `bosun://auth/callback?state=${encodeURIComponent(state)}&error=${encodeURIComponent(error)}`;
      return returns === "app" ? oauthSeeOther(link, state) : oauthPage({ result: "failed", title, detail, link, follow: true });
    };
    if (err === STALE_STATE) {
      // This page is over, but the person may be signed in through a newer one, so it doesn't send them back with an error.
      if (returns === "app") return fail("expired", "", "");
      await nativeOAuth.fail(state, "expired");
      return staleSignInPage();
    }
    if (err) return fail(/^[A-Za-z0-9_-]{1,64}$/.test(err) ? err : "oauth_failed", "登录未完成", "授权未通过或已取消，请返回 Bosun 重试。");
    const session = await loginSession(req.headers);
    const rawCookies = (req.headers.get("Cookie") ?? "").split(";").map(c => c.trim());
    const sessionCookie = rawCookies.find(c => /^(?:__Secure-)?better-auth\.session_token=/.test(c));
    if (!session || !sessionCookie) return fail("oauth_failed", "登录未完成", "未能读取登录会话，请返回 Bosun 重试。");
    const bound = await webAccount(session.user.id);
    if (bound?.disabled) return fail("account_disabled", "账号已停用", "此账号已被停用。");
    if (!confirming && returns === "ask") {
      return oauthPage({
        title: "确认登录 Bosun",
        detail: "如果这次登录不是你本人发起的，请取消。",
        confirm: { email: session.user.email, action: "/v0/auth/oauth/complete", field: "state", value: state, label: "确认登录" },
      });
    }
    const code = b64u(crypto.getRandomValues(new Uint8Array(32)));
    await nativeOAuth.finish(state, {
      code, codeOnly: returns !== "ask", userId: session.user.id, email: session.user.email, cookie: sessionCookie,
    });
    const redeem = `code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    if (returns === "app") return oauthSeeOther(`bosun://auth/callback?${redeem}`, state);
    if (returns !== "ask") return oauthSeeOther(`http://127.0.0.1:${returns}/oauth/callback?${redeem}`, state);
    const done = oauthDonePage(`bosun://auth/callback?${redeem}`);
    done.headers.append("Set-Cookie", oauthCookie(state, "", 0));
    return done;
  }

  /** Better Auth keeps one attempt per browser, for a few minutes. An older or later page ends with this error. */
  const STALE_STATE = "state_mismatch";
  const staleSignInPage = () => oauthPage({
    result: "failed", title: "这个登录页面已过期",
    detail: "它等得太久，或者你后来又打开了一个登录页面。如果 Bosun 已经登录，关掉这个页面就行；还没有登录的话，请回到 Bosun 重新登录。",
    link: "bosun://auth/callback",
  });

  const oauthDonePage = (link: string, follow = true) => oauthPage({ result: "done", title: "登录成功", detail: "正在回到 Bosun，这个页面可以关掉了。", link, follow });

  function nativeOAuthSessionResponse(entry: NativeOAuthSession): Response {
    const headers = new Headers(noStore);
    const secureAttr = url.protocol === "https:" ? "; Secure" : "";
    const sameSite = crossOriginHttps ? "None" : "Lax";
    headers.append("Set-Cookie", `${entry.cookie}; Path=/; HttpOnly; SameSite=${sameSite}${secureAttr}`);
    return Response.json({ status: "ok", user: { id: entry.userId, email: entry.email } }, { status: 200, headers });
  }

  async function handleNativeOAuthExchange(req: Request, clientIp: string): Promise<Response> {
    if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
    if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
    const body = await smallJson(req, "application/json", 2048);
    if (typeof body !== "object") return reject("invalid", body === "too_large" ? 413 : 400);
    let parsed: { code?: unknown; state?: unknown; pollSecret?: unknown };
    try { parsed = JSON.parse(body.text); } catch { return reject("invalid", 400); }
    if (typeof parsed?.code !== "string" || typeof parsed?.state !== "string" || typeof parsed?.pollSecret !== "string") return reject("invalid", 400);
    // The deep link carries the code and state; only the client that started the flow holds the secret behind the state.
    if (oauthStateFromPollSecret(parsed.pollSecret) !== parsed.state) return reject("invalid_code", 400);
    const session = await nativeOAuth.exchange(parsed.state, parsed.code);
    return session ? nativeOAuthSessionResponse(session) : reject("invalid_code", 400);
  }

  async function handleNativeOAuthPoll(req: Request, clientIp: string): Promise<Response> {
    if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
    if (options.rateLimit !== false && !await charge(oauthPolls, clientIp || undefined)) return throttled(2);
    const body = await smallJson(req, "application/json", 1024);
    if (typeof body !== "object") return reject("invalid", body === "too_large" ? 413 : 400);
    let parsed: { pollSecret?: unknown };
    try { parsed = JSON.parse(body.text); } catch { return reject("invalid", 400); }
    if (typeof parsed?.pollSecret !== "string") return reject("invalid", 400);
    const state = oauthStateFromPollSecret(parsed.pollSecret);
    if (!state) return reject("invalid", 400);
    // An attempt that finished without a confirmation stays pending here: the poll secret alone must not collect it.
    const result = await nativeOAuth.poll(state);
    if (result.status === "ok") return nativeOAuthSessionResponse(result.session);
    if (result.status === "pending") return json({ status: "pending" }, 202);
    return result.status === "expired" ? reject("expired", 410) : reject(result.error, 400);
  }

  async function handleMachineEmailSignIn(req: Request, path: string, clientIp: string): Promise<Response> {
    const reqOrigin = req.headers.get("Origin");
    if (reqOrigin && !isAllowedOrigin(reqOrigin)) return reject("forbidden", 403);
    if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
    const body = await smallJson(req);
    if (body === "too_large") return reject("invalid", 413);
    if (body === "invalid") return reject("invalid", 400);
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body.text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reject("invalid", 400);
      raw = parsed as Record<string, unknown>;
    } catch { return reject("invalid", 400); }
    const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
    if (!isDeviceId(raw.device) || !VALID_EMAIL.test(email) || email.length > 254) return reject("invalid", 400);
    const headers = new Headers();
    if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);

    // Machine sign-in only attaches to an existing, non-disabled Bosun account (never creates phantom users or first admin).
    const owner = await findUser(email);
    const existingAccount = owner ? await webAccount(owner.id) : null;

    if (path.endsWith("/start")) {
      if (Object.keys(raw).length !== 2) return reject("invalid", 400);
      if (options.rateLimit !== false && !await charge(loginMail, "machine:" + email)) return throttled(60);
      if (!owner || !existingAccount || existingAccount.disabled) return json({ ok: true });
      try {
        const sendResp = await auth.api.sendVerificationOTP({ headers, body: { email, type: "sign-in" }, asResponse: true });
        if (sendResp.status === 429) return throttled(60);
        if (sendResp.status >= 500) return reject("unavailable", 503);
      } catch (error) {
        if (error instanceof APIError && error.statusCode === 429) return throttled(60);
        if (error instanceof APIError && error.statusCode === 503) return reject("unavailable", 503);
        // Do not disclose whether an email has an account.
      }
      return json({ ok: true });
    }

    if (Object.keys(raw).length !== 3 || typeof raw.otp !== "string" || !/^\d{6}$/.test(raw.otp.trim())) {
      return reject("invalid", 400);
    }
    if (options.rateLimit !== false && !await charge(loginUsers, "machine:" + email)) return throttled(2);
    if (!owner || !existingAccount || existingAccount.disabled) return reject("invalid_code", 401);
    const signInResponse = await auth.api.signInEmailOTP({
      headers,
      body: { email, otp: raw.otp.trim() },
      asResponse: true,
    });
    if (!signInResponse.ok) {
      return reject(signInResponse.status === 429 ? "rate_limit" : "invalid_code", signInResponse.status === 429 ? 429 : 401);
    }
    const cookieHeader = signInResponse.headers.getSetCookie().map(c => c.split(";", 1)[0]).filter(Boolean).join("; ");
    const sessionHeaders = new Headers({ Cookie: cookieHeader });
    const session = await loginSession(sessionHeaders);
    // Clean up temporary web session immediately; headless CLI only receives a scoped BosunMachine token.
    if (cookieHeader) {
      await auth.api.signOut({ headers: sessionHeaders }).catch(() => {});
    }
    if (!session || session.user.id !== owner.id) return reject("unauthorized", 401);
    const account = await webAccount(session.user.id);
    if (!account) return reject("no_account", 403);
    if (account.disabled) return reject("disabled", 403);
    const issued = await machineAuth.issueDirect(account.accountId, session.user.id, raw.device, clientIp);
    if ("error" in issued && issued.error) return reject(issued.error, issued.status);
    return json(issued);
  }

  /** A machine that this server made signs in with the ticket it was given. */
  async function handleMachineTicket(req: Request, clientIp: string): Promise<Response> {
    if (options.rateLimit !== false && !await charge(loginRequests, clientIp)) return throttled(2);
    const body = await smallJson(req, "application/json", 512);
    if (typeof body !== "object") return reject("invalid", 400);
    let raw: unknown;
    try { raw = JSON.parse(body.text); } catch { return reject("invalid", 400); }
    if (!raw || typeof raw !== "object" || Object.keys(raw).length !== 2) return reject("invalid", 400);
    const { ticket, device } = raw as Record<string, unknown>;
    if (!isDeviceId(device)) return reject("invalid", 400);
    const machine = await services.redeemCloudTicket?.(ticket, device);
    const account = machine && await relayAccount(store, machine.account);
    if (!account || account.disabled) return reject("expired", 410);
    // Machines of one host share an address, so each counts by itself.
    const issued = await machineAuth.issueDirect(account.accountId, account.userId, device, "cloud:" + machine.id);
    return issued.error ? reject(issued.error, issued.status) : json(issued);
  }

  const machinePairLanding = () => oauthPage({
    title: "在 Bosun 中打开此链接",
    detail: "请使用手机上的 Bosun 应用扫描终端里的二维码完成机器添加，或在终端按回车改用账号登录。",
  });

  let script: Promise<Bun.BuildArtifact> | undefined;
  async function serveClient() {
    script ??= Bun.build({ entrypoints: [import.meta.dir + "/admin-client.ts"], target: "browser", minify: true }).then(result => {
      if (!result.success || !result.outputs[0]) throw new Error("Could not build the relay admin client");
      return result.outputs[0];
    });
    return new Response(await script, { headers: { ...noStore, "Content-Type": "text/javascript; charset=utf-8" } });
  }
  const redirect = (path: string) => new Response(null, { status: 303, headers: { ...noStore, Location: path } });
  const signIn = (machine = false) => html(`<h1>Sign in to Bosun relay</h1>${machine ? '<span id="machine-sign-in"></span>' : ""}
    ${options.stagingFixedOtp || options.sendEmail ? `<p><label>Email <input id="email" type="email" autocomplete="username" required></label> <button id="send-code">Send code</button></p>
      <p><label>One-time code <input id="code" autocomplete="one-time-code" inputmode="numeric" required></label> <button id="submit-code">Sign in</button></p>` : ""}
    ${options.github ? '<button id="github">Sign in with GitHub</button>' : ""}
    <button id="passkey-sign-in">Sign in with a passkey</button>`);
  const profile = '<p><button id="passkey-add">Add a passkey</button> <button id="sign-out">Sign out</button></p>';

  async function adminPage(userId: string, account: RelayAccount | null): Promise<Response> {
    let devices = "<p>No device list registered.</p>";
    if (account) {
      const lastSeen = await store.lastSeen(account.accountId);
      const added = new Map<string, number>(), revoked = new Map<string, number>();
      const entries = (await services.listOf(account.accountId)).entries;
      for (const entry of entries) {
        if (entry.op === "add") added.set(entry.device, entry.at);
        if (entry.op === "revoke") revoked.set(entry.device, entry.at);
      }
      const online = new Set<string>();
      for (const device of added.keys()) if (await services.online(account.accountId, device)) online.add(device);
      const rows = entries.flatMap(entry => entry.op === "add" ? [
        `<tr><td>${escape(entry.device)}</td><td>${entry.role}</td><td>${iso(added.get(entry.device))}</td><td>${iso(revoked.get(entry.device))}</td><td>${online.has(entry.device) ? "Online" : "Offline"}</td><td>${iso(lastSeen.get(entry.device))}</td></tr>`,
      ] : []).join("");
      devices = `<p>${escape(account.accountId)}</p><table><thead><tr><th>Device</th><th>Role</th><th>Added</th><th>Revoked</th><th>Presence</th><th>Last seen</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
    if (options.stagingFixedOtp || !(await isAdmin(userId))) return html(`<h1>Your devices</h1>${profile}${devices}`);
    const rows = pg ? await pg.adminAccounts() : sqlite!.db.query<RelayAccount & { email: string }, []>(
      'SELECT r.*, u.email FROM relay_accounts r JOIN "user" u ON u.id = r.userId ORDER BY r.createdAt').all();
    const users = rows.map(row => `<li>${escape(row.email)} · ${escape(row.accountId)} · ${row.disabled ? "Disabled" :
      `<form method="post" action="/admin/disable"><button name="account" value="${escape(row.accountId)}">Disable</button></form>`}</li>`).join("");
    return html(`<h1>Your devices</h1>${profile}${devices}<h2>Relay accounts</h2><ul>${users}</ul>
      <form method="post" action="/admin/invite"><label>Email <input name="email" type="email" required></label> <button>Invite</button></form>`);
  }

  async function fetch(req: Request, path: string, clientIp: string): Promise<Response> {
    try { return await route(req, path, clientIp); }
    catch (error) {
      // Shared limits and one-time state cannot be checked now. Refuse instead of deciding on local state.
      if (!(error instanceof CoordinationError)) throw error;
      return Response.json({ error: "unavailable" }, { status: 503, headers: { ...noStore, "Retry-After": "2" } });
    }
  }

  async function route(req: Request, path: string, clientIp: string): Promise<Response> {
    await ready;
    if (path === LOGIN_METHODS_PATH || path.startsWith(LOGIN_METHODS_PATH + "/")) return loginMethods(req, path, clientIp);
    if (path.startsWith("/api/auth/")) {
      const headers = new Headers(req.headers);
      headers.delete(CLIENT_IP_HEADER);
      if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
      if (options.rateLimit !== false && req.method === "POST" && path === "/api/auth/email-otp/send-verification-otp") {
        return handleEmailOtpSend(req, headers);
      }
      return auth.handler(new Request(req, { headers }));
    }
    if (path === RECOVERY_ROTATE_PATH) {
      if (req.method !== "POST" || !services.recovery?.available()) return recoveryError("recovery_upgrade_required", 404);
      if (!isAllowedOrigin(req.headers.get("Origin"))) return recoveryError("forbidden", 403);
      return services.recovery.rotate(req, clientIp, async () => {
        const session = await auth.api.getSession({
          headers: req.headers, query: { disableCookieCache: true, disableRefresh: true },
        });
        return session && !isTester(session.user.email) ? { userId: session.user.id, createdAt: new Date(session.session.createdAt).getTime() } : null;
      });
    }
    if (path === RECOVERY_ROTATE_ABORT_PATH) {
      if (req.method !== "POST" || !services.recovery?.configured()) return recoveryError("recovery_upgrade_required", 404);
      if (!isAllowedOrigin(req.headers.get("Origin"))) return recoveryError("forbidden", 403);
      return services.recovery.abort(req, clientIp);
    }
    if (req.method === "GET" && path === "/v0/auth/providers") {
      return json({
        email: !!(options.sendEmail || options.stagingFixedOtp),
        github: !!options.github,
        google: !!options.google,
        passkey: true,
      });
    }
    if (req.method === "GET" && path === "/v0/auth/oauth/start") {
      const started = await handleNativeOAuthStart(req, clientIp);
      if (started.status < 400 || !req.headers.get("Accept")?.includes("text/html")) return started;
      // A person is looking at this tab, so say what happened in words.
      return oauthPage({
        result: "failed",
        title: "登录没有开始",
        detail: started.status === 429 ? "尝试次数太多，请稍等一会儿再试。" : "登录服务暂时没有响应，请返回 Bosun 重试。",
        link: "bosun://auth/callback?error=oauth_failed",
        status: started.status,
      });
    }
    if ((req.method === "GET" || req.method === "POST") && path === "/v0/auth/oauth/complete") return handleNativeOAuthComplete(req);
    if (req.method === "GET" && path === "/v0/auth/oauth/failed") {
      return new URL(req.url).searchParams.get("error") === STALE_STATE ? staleSignInPage()
        : oauthPage({ result: "failed", title: "登录未完成", detail: "授权没有完成，请回到 Bosun 重新登录。" });
    }
    if ((req.method === "GET" || req.method === "POST") && path === "/v0/auth/oauth/link") return handleLink(req, clientIp);
    if (req.method === "GET" && path === "/v0/auth/oauth/linked") return linkedPage(new URL(req.url).searchParams);
    if (req.method === "GET" && path === "/v0/auth/oauth/done") {
      // The desktop app has the code and brings itself to the front, so the link is only there to click.
      return oauthDonePage("bosun://auth/callback", false);
    }
    if (req.method === "POST" && path === "/v0/auth/oauth/exchange") return handleNativeOAuthExchange(req, clientIp);
    if (req.method === "POST" && path === "/v0/auth/oauth/poll") return handleNativeOAuthPoll(req, clientIp);
    if (req.method === "GET" && path === "/m/pair") return machinePairLanding();
    if (path === "/v0/accounts/vault" || path.startsWith("/v0/accounts/vault/")) return handleVault(req, path, clientIp);
    if (req.method === "POST" && (path === "/v0/machine-sign-in/email/start" || path === "/v0/machine-sign-in/email/verify")) {
      return handleMachineEmailSignIn(req, path, clientIp);
    }
    if (req.method === "POST" && path === "/v0/machine-sign-in/ticket") return handleMachineTicket(req, clientIp);
    if (req.method === "POST" && (path === "/v0/machine-sign-in/start" || path === "/v0/machine-sign-in/poll")) {
      const body = await smallJson(req);
      try {
        const raw = typeof body === "object" && JSON.parse(body.text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1) return reject("invalid", 400);
        const result = await (path.endsWith("/start") ? machineAuth.start(raw.device, clientIp) : machineAuth.poll(raw.poll));
        if (result.error) return reject(result.error, result.status);
        return json(result);
      } catch (error) {
        if (error instanceof CoordinationError) throw error;
        return reject("invalid", 400);
      }
    }
    if (path === "/v0/join-announcements" && req.method === "POST") {
      const authorization = req.headers.get("Authorization");
      if (authorization?.startsWith("BosunMachine ")) {
        const token = authorization.slice("BosunMachine ".length);
        const binding = await machineAuth.session(token);
        if (!binding) return reject("unauthorized", 401);
        return announce(req, binding.user, { ...binding, token });
      }
    }
    if (req.method === "GET" && path === "/admin/sign-in") return signIn(new URL(req.url).searchParams.get("machine") === "1");
    if (req.method === "GET" && path === "/admin/client.js") return serveClient();
    const session = await loginSession(req.headers);
    if (!session) {
      if (req.method === "GET" && path === "/admin/machine-sign-in") return redirect("/admin/sign-in?machine=1");
      return path === "/admin" && req.method === "GET" ? redirect("/admin/sign-in") : reject("unauthorized", 401);
    }
    const { user } = session;
    const account = await webAccount(user.id);
    if (account?.disabled) return reject("disabled", 403);
    if (path === "/v0/accounts/reset" && req.method === "POST") {
      if (!isAllowedOrigin(req.headers.get("Origin"))) return reject("forbidden", 403);
      if (!account || !user.emailVerified || !resetAllowed(user.email) || !fresh(session.session)) return reject("reauth_required", 403);
      return locked(account.accountId, async () => {
        const result = await createAccount(req, user, { old: account.accountId, session: session.session.id });
        if (result.status === 201) {
          await deleteVaultRow(account.accountId);
          await services.disable(account.accountId);
          await services.notifyReset?.(account.accountId);
        }
        return result;
      });
    }
    if (path === "/v0/join-announcements" && req.method === "POST") return announce(req, user.id);
    if (path === "/admin/machine-sign-in") {
      if (!account) return reject("forbidden", 403);
      if (req.method === "GET") return html(`<h1>Approve Bosun CLI sign-in</h1>
        <p>Enter the code shown by the Bosun CLI you started. You will still need to approve machine pairing in Bosun.</p>
        <form method="post"><label>CLI code <input name="code" autocomplete="off" maxlength="10" required></label>
        <button>Approve CLI sign-in</button></form>`);
      if (req.method === "POST") {
        if (req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
        const body = await smallJson(req, "application/x-www-form-urlencoded");
        if (typeof body !== "object") return reject("invalid", 400);
        const code = new URLSearchParams(body.text).get("code");
        const failure = await machineAuth.approve(code ?? "", account.accountId, user.id);
        if (failure === "rate_limit") return reject(failure, 429);
        if (failure) return html('<h1>Invalid or expired code</h1><a href="/admin/machine-sign-in">Try again</a>');
        return html("<h1>CLI sign-in approved</h1><p>Return to the terminal and complete pairing with an existing Bosun client.</p>");
      }
    }
    if (path === "/v0/accounts") {
      if (req.method === "GET") {
        if (!account) return json(null);
        const [sponsorOnline, sponsorReachable, vaults] = await Promise.all([
          services.sponsorOnline(account.accountId),
          services.sponsorReachable ? services.sponsorReachable(account.accountId) : services.sponsorOnline(account.accountId),
          vaultSummaries(account.accountId),
        ]);
        return json({
          ...account,
          ...(resetAllowed(user.email) && { emailResetV1: true }),
          email: user.email,
          sponsorOnline,
          sponsorReachable,
          pairV1: true,
          vaults,
          ...(services.recovery?.available() && { recoveryRotationV1: true, recoveryRotationAbortV1: true }),
          ...(services.webPushPublicKey && { webPushPublicKey: services.webPushPublicKey }),
        });
      }
      if (req.method === "POST") {
        const reqOrigin = req.headers.get("Origin");
        if (reqOrigin && !isAllowedOrigin(reqOrigin)) return reject("forbidden", 403);
        if (!account && isTester(user.email) && !(user.emailVerified &&
            await testerState.mayBind(user.email.toLowerCase(), session.session.id, Date.now()))) return reject("tester_claim_required", 403);
        return createAccount(req, user);
      }
    }
    if (path === "/admin" && req.method === "GET") return adminPage(user.id, account);
    if ((path === "/admin/disable" || path === "/admin/invite") && req.method === "POST") {
      if (options.stagingFixedOtp || !(await isAdmin(user.id)) || req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
      const form = await req.formData();
      if (path === "/admin/disable") {
        const target = form.get("account");
        if (typeof target !== "string") return reject("invalid", 400);
        const disable = async () => {
          const disabled = pg ? await pg.disable(target) : sqlite!.db.transaction(() => {
            const { db } = sqlite!;
            const row = relayAccount(sqlite!, target);
            if (!row) return false;
            db.query("UPDATE relay_accounts SET disabled = 1 WHERE accountId = ?").run(target);
            db.query('DELETE FROM "session" WHERE userId = ?').run(row.userId);
            return true;
          })();
          if (disabled) await services.disable(target);
          return disabled;
        };
        const disabled = await (services.withAccount ? services.withAccount(target, disable) : disable());
        if (!disabled) return reject("not_found", 404);
      } else {
        const email = form.get("email");
        if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) return reject("invalid", 400);
        if (pg) await pg.addInvite(email);
        else sqlite!.db.query("INSERT OR IGNORE INTO relay_invites VALUES (?)").run(email.toLowerCase());
      }
      return redirect("/admin");
    }
    return reject("not_found", 404);
  }

  return { fetch, get ready() { return ready; }, prepareAgain, pruneVaults };
}
