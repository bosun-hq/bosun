import { passkey } from "@better-auth/passkey";
import { DeviceList, entryHash, isAccountId, isDeviceId } from "@bosun/identity";
import { b64u, fromB64u, isRelayLoopback, MessageBudget, RateWindow } from "@bosun/protocol";
import { betterAuth, APIError, type Where } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { getMigrations } from "better-auth/db/migration";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { emailOTP } from "better-auth/plugins";
import { Store } from "./store.ts";
import type { PgStore } from "./pg-store.ts";
import { pgAccountDb, pgRelayAccount } from "./pg-account-db.ts";
import { sqliteAuthSchema } from "./sqlite-accounts-schema.ts";
import { pgAuthAdapter } from "./pg-auth-adapter.ts";
import { RECOVERY_ROTATE_ABORT_PATH, RECOVERY_ROTATE_PATH, recoveryError } from "./recovery-admission.ts";
import { machineSignIn } from "./machine-sign-in.ts";
import { parseDevice, validated } from "./wire.ts";
import { isPrivateStagingOtp, isStagingAccountOrigin, randomEmailOtp, stagingEmails, stagingOtp, type StagingOtpConfig } from "./staging-otp.ts";
import { stagingOtpState, testerAttemptWindowMs } from "./staging-otp-state.ts";
import { InProcessActorHost } from "./actor.ts";

export type Registration = "closed" | "invite" | "open";
export type EmailSender = (message: { email: string; otp: string }) => Promise<void>;
export interface AccountOptions {
  origin: string;
  secret: string;
  registration?: Registration;
  sendEmail?: EmailSender;
  stagingFixedOtp?: boolean;
  testerOtp?: StagingOtpConfig;
  /** Disable only for local fixtures that exercise many sign-ins at once. */
  rateLimit?: boolean;
  github?: { clientId: string; clientSecret: string };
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
  listOf(account: string): Awaitable<DeviceList>;
  online(account: string, device: string): boolean;
  disable(account: string): Awaitable<void>;
  withAccount?<T>(account: string, fn: () => Promise<T>): Promise<T>;
  recovery?: {
    configured(): boolean;
    available(): boolean;
    rotate(req: Request, ip: string, session: () => Promise<{ userId: string; createdAt: number } | null>): Promise<Response>;
    abort(req: Request, ip: string): Promise<Response>;
  };
  now(): number;
}

const MAX_GENESIS = 4096;
const CLIENT_IP_HEADER = "x-bosun-relay-client-ip";
export const LOGIN_METHODS_PATH = "/v0/account/login-methods";
const LOGIN_FRESH_SECONDS = 300;
const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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
  if (!(store instanceof Store)) return pgRelayAccount(store.db, account);
  return store.db.query<RelayAccount, [string]>("SELECT * FROM relay_accounts WHERE accountId = ?").get(account);
}

export function relayAccounts(store: Store | PgStore, options: AccountOptions, services: Services) {
  if (options.stagingFixedOtp && !isStagingAccountOrigin(options.origin)) {
    throw new Error("Fixed email OTP requires a staging account origin");
  }
  const registration = options.registration ?? "invite";
  const sqlite = store instanceof Store ? store : undefined;
  const pg = store instanceof Store ? undefined : pgAccountDb(store.db, registration);
  const url = new URL(options.origin);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isRelayLoopback(url.hostname));
  if (url.origin !== options.origin || !secure || options.secret.length < 32) {
    throw new Error("relay accounts require an HTTPS origin (or HTTP on loopback) and a Better Auth secret of at least 32 characters");
  }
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
  const signupAllowed = async (email: string) => !(await hasAdmin()) || registration === "open" ||
    (registration === "invite" && await invite(email));
  const otpRecipients = new RateWindow(3);
  const testerOtp = options.stagingFixedOtp ? options.testerOtp : undefined;
  const fixedCode = testerOtp?.code;
  if (testerOtp?.emails.size && (!fixedCode || !isPrivateStagingOtp(fixedCode))) throw new Error("Named testers require a private OTP");
  const isBuiltInFixture = (email: string) => options.stagingFixedOtp === true && stagingEmails.includes(email.toLowerCase());
  const isTester = (email: string) => testerOtp?.emails.has(email.toLowerCase()) === true;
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

  const auth = betterAuth({
    baseURL: options.origin,
    secret: options.secret,
    database: store instanceof Store
      ? drizzleAdapter(drizzle(store.db), { provider: "sqlite", schema: sqliteAuthSchema })
      : pgAuthAdapter(store.db),
    telemetry: { enabled: false },
    logger: { disabled: true },
    rateLimit: { enabled: options.rateLimit ?? true },
    ...(options.stagingFixedOtp && { hooks: {
      before: createAuthMiddleware(async ctx => {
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
        const login = "stagingTesterLogin" in ctx.context ? ctx.context.stagingTesterLogin as
          { email: string; ticket?: string; claimUntil?: number } | undefined : undefined;
        const session = ctx.context.newSession;
        if (!login || !session || session.user.email.toLowerCase() !== login.email) return;
        if (login.claimUntil) await testerState.rememberClaim(login.email, session.session.id, login.claimUntil, Date.now());
        if (login.ticket) await testerState.accepted(login.ticket);
      }),
    } }),
    session: { freshAge: LOGIN_FRESH_SECONDS },
    // Only the guarded account route can mutate these sign-in methods.
    disabledPaths: ["/unlink-account", "/passkey/delete-passkey", "/email-otp/request-email-change", "/email-otp/change-email"],
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    // An OAuth sign-in must not recreate an explicitly removed link by matching its email.
    account: { encryptOAuthTokens: true, accountLinking: { disableImplicitLinking: true } },
    ...(options.github ? { socialProviders: { github: options.github } } : {}),
    // PostgreSQL enforces the guards in the adapter transaction. Hooks would need a second pooled connection.
    ...(!pg && { databaseHooks: {
      user: { create: { before: async (user) => {
        if (await signupAllowed(user.email) && (user.emailVerified || (registration === "open" && await hasAdmin()))) return;
        throw new APIError("FORBIDDEN", { message: "Registration unavailable" });
      } } },
      session: { create: { before: async (session) => {
        if ((await webAccount(session.userId))?.disabled) throw new APIError("FORBIDDEN", { message: "Account disabled" });
      } } },
    } }),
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
            if (options.rateLimit !== false && !otpRecipients.take(email.toLowerCase(), performance.now())) {
              throw new APIError("TOO_MANY_REQUESTS", { code: "RATE_LIMITED", message: "Try again later" });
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
        async sendVerificationOTP({ email, otp, type }) {
          if ((type !== "sign-in" && type !== "change-email") || isFixtureEmail(email)) return;
          if (type === "sign-in" && fixtureOnly) return;
          if (!options.sendEmail) throw new APIError("SERVICE_UNAVAILABLE", { message: "Email sign-in unavailable" });
          if (type === "sign-in") {
            const user = await findUser(email);
            if (user ? (await webAccount(user.id))?.disabled : !(await signupAllowed(email))) return;
          }
          try { await options.sendEmail({ email, otp }); }
          catch { throw new APIError("SERVICE_UNAVAILABLE", { message: "Email sign-in unavailable" }); }
        },
      }),
      passkey({
        rpName: "Bosun relay", rpID: url.hostname, origin: options.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      }),
    ],
  });

  const ready = (async () => {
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
      db.run('INSERT OR IGNORE INTO relay_admin SELECT 1, id FROM "user" ORDER BY rowid LIMIT 1');
      // The insert and first-admin assignment are atomic, including concurrent sign-ups through different providers.
      const guard = {
        open: "0",
        closed: "1",
        invite: "(NEW.emailVerified != 1 OR NOT EXISTS (SELECT 1 FROM relay_invites WHERE email = lower(NEW.email)))",
      }[registration];
      db.run(`CREATE TEMP TRIGGER relay_user_registration BEFORE INSERT ON "user"
        WHEN (EXISTS (SELECT 1 FROM relay_admin) AND ${guard})
          OR (NOT EXISTS (SELECT 1 FROM relay_admin) AND NEW.emailVerified != 1)
        BEGIN SELECT RAISE(ABORT, 'Registration unavailable'); END`);
      db.run(`CREATE TEMP TRIGGER relay_first_admin AFTER INSERT ON "user"
        BEGIN INSERT OR IGNORE INTO relay_admin VALUES (1, NEW.id); END`);
      // A concurrent disable can occur between Better Auth's async hook and the adapter insert.
      db.run(`CREATE TEMP TRIGGER relay_disabled_session BEFORE INSERT ON "session"
        WHEN EXISTS (SELECT 1 FROM relay_accounts WHERE userId = NEW.userId AND disabled = 1)
        BEGIN SELECT RAISE(ABORT, 'Account disabled'); END`);
    })();
  })();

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

  async function createAccount(req: Request, user: { id: string; email: string; emailVerified: boolean }): Promise<Response> {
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
    const hash = entryHash(genesis);
    if (pg) {
      const outcome = await pg.createAccount({
        accountId, userId: user.id, email: user.email, emailVerified: user.emailVerified,
        envelope: text, hash, now: services.now(),
      });
      if (outcome === "created") return json({ accountId }, 201);
      if (outcome === "duplicate") return json({ accountId });
      return reject(outcome, outcome === "account_exists" ? 409 : 403);
    }
    const { db } = sqlite!;
    return db.transaction(() => {
      const existing = db.query<RelayAccount, [string]>("SELECT * FROM relay_accounts WHERE userId = ?").get(user.id);
      if (existing) {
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
      if (!admin && registration !== "open" && !invited) {
        return reject("registration_unavailable", 403);
      }
      if (relayAccount(sqlite!, accountId)) return reject("account_exists", 409);
      if (sqlite!.devHead(accountId)) return reject("account_exists", 409);
      sqlite!.devAppend(accountId, 1, hash, text, services.now());
      db.query("INSERT INTO relay_accounts (accountId, userId, createdAt) VALUES (?, ?, ?)").run(accountId, user.id, services.now());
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

  const machineAuth = machineSignIn(services.now);
  const loginRequests = new MessageBudget({ perSecond: 40, burst: 80 }, { perSecond: 2, burst: 32 });
  const loginUsers = new MessageBudget({ perSecond: 30, burst: 60 }, { perSecond: 1, burst: 24 });
  const loginMail = new MessageBudget({ perSecond: 10, burst: 40 }, { perSecond: 1 / 60, burst: 1 });
  const loginActors = new InProcessActorHost();
  let lastPruned = 0;
  const emailEnabled = (email: string) => isFixtureEmail(email) || !!options.sendEmail;

  function charge(budget: MessageBudget, key: string | undefined): boolean {
    const at = performance.now();
    if (at - lastPruned >= 60_000) {
      lastPruned = at;
      for (const limiter of [loginRequests, loginUsers, loginMail]) limiter.prune(at);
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
    if (req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
    if (!charge(loginRequests, clientIp || undefined)) return throttled(2);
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
      if (!charge(loginUsers, "reauth:" + scope)) return throttled(2);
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
      if (!charge(loginUsers, "reauth:" + scope)) return throttled(2);
      if (begin && !charge(loginMail, "reauth:" + scope)) return throttled(60);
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
    if (!charge(loginUsers, bound.accountId)) return throttled(2);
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
      type GithubRow = { id: string; createdAt: Date | string };
      const owner = { field: "userId", value: user.id };
      const provider = { field: "providerId", value: "github" };
      const verifiedEmail = !!user.emailVerified && emailEnabled(user.email);
      const passkeys = () => adapter.findMany<PasskeyRow>({ model: "passkey", where: [owner], limit: 128 });
      const github = () => adapter.findMany<GithubRow>({ model: "account", where: [owner, provider], limit: 128 });
      const date = (value?: Date | string | null) => value ? new Date(value).getTime() : null;
      const snapshot = async (address = user.email, verified = user.emailVerified) => {
        const [keys, links] = await Promise.all([passkeys(), github()]);
        return {
          account: bound.accountId,
          email: { address, verified, canSignIn: verified && emailEnabled(address), canChange: !isTester(address) && !!(options.sendEmail || options.stagingFixedOtp) },
          passkeys: keys.map(key => ({ id: key.id, name: key.name ?? null, createdAt: date(key.createdAt) })),
          github: links.map(link => ({ id: link.id, linkedAt: date(link.createdAt), canSignIn: !!options.github })),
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
      if (op === "/passkeys/delete" || op === "/github/unlink") {
        if (!exact("id") || typeof body.id !== "string" || !body.id || body.id.length > 128) return reject("invalid", 400);
        const key = op === "/passkeys/delete";
        const model = key ? "passkey" : "account";
        const scope = key ? [owner] : [owner, provider];
        const where = [...scope, { field: "id", value: body.id }];
        if (!await adapter.findOne({ model, where })) return reject("not_found", 404);
        const hasOther = (queryModel: string, queryScope: Where[]) => adapter.findOne({ model: queryModel, where: queryScope });
        const other = verifiedEmail || (key
          ? await hasOther("passkey", [...scope, { field: "id", operator: "ne", value: body.id }]) ||
            (!!options.github && (await github()).length > 0)
          : (await passkeys()).length > 0 ||
            (!!options.github && await hasOther("account", [...scope, { field: "id", operator: "ne", value: body.id }])));
        if (!other) return reject("last_method", 409);
        await adapter.delete({ model, where });
        return json(await snapshot());
      }
      if (op === "/email/begin" || op === "/email/finish") {
        const begin = op.endsWith("/begin");
        if (!email || !(begin ? exact("email") : exact("email", "otp") && otp) || email === user.email) return reject("invalid", 400);
        // Apply identical destination handling for ordinary and named addresses. Delivery to named addresses
        // is suppressed. The built-in fixtures stay in their original email-change group.
        if (isBuiltInFixture(user.email) !== isBuiltInFixture(email)) return reject("forbidden", 403);
        if (!isBuiltInFixture(email) && !options.sendEmail) return reject("unavailable", 503);
        if (begin && (!charge(loginMail, "change:" + bound.accountId) || !charge(loginMail, "destination:" + email))) {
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

  async function announce(req: Request, userId: string, scoped?: { device: string; account: string; token: string }): Promise<Response> {
    if (req.headers.get("Origin") !== options.origin) return reject("forbidden", 403);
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
    if (scoped && !machineAuth.consume(scoped.token)) return reject("unauthorized", 401);
    const claim = () => pg ? pg.claimAnnouncement(account.accountId, notice.rv, services.now())
      : claimAnnouncement!.immediate(account.accountId, notice.rv, services.now());
    const code = await services.announce(account.accountId, notice, claim);
    if (code) return reject(code, code === "expired" ? 410 : code === "rate_limit" ? 429 : 409);
    return new Response(null, { status: 204, headers: noStore });
  }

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
      const rows = entries.flatMap(entry => entry.op === "add" ? [
        `<tr><td>${escape(entry.device)}</td><td>${entry.role}</td><td>${iso(added.get(entry.device))}</td><td>${iso(revoked.get(entry.device))}</td><td>${services.online(account.accountId, entry.device) ? "Online" : "Offline"}</td><td>${iso(lastSeen.get(entry.device))}</td></tr>`,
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
    await ready;
    if (path === LOGIN_METHODS_PATH || path.startsWith(LOGIN_METHODS_PATH + "/")) return loginMethods(req, path, clientIp);
    if (path.startsWith("/api/auth/")) {
      const headers = new Headers(req.headers);
      headers.delete(CLIENT_IP_HEADER);
      if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
      return auth.handler(new Request(req, { headers }));
    }
    if (path === RECOVERY_ROTATE_PATH) {
      if (req.method !== "POST" || !services.recovery?.available()) return recoveryError("recovery_upgrade_required", 404);
      if (req.headers.get("Origin") !== options.origin) return recoveryError("forbidden", 403);
      return services.recovery.rotate(req, clientIp, async () => {
        const session = await auth.api.getSession({
          headers: req.headers, query: { disableCookieCache: true, disableRefresh: true },
        });
        return session && !isTester(session.user.email) ? { userId: session.user.id, createdAt: new Date(session.session.createdAt).getTime() } : null;
      });
    }
    if (path === RECOVERY_ROTATE_ABORT_PATH) {
      if (req.method !== "POST" || !services.recovery?.configured()) return recoveryError("recovery_upgrade_required", 404);
      if (req.headers.get("Origin") !== options.origin) return recoveryError("forbidden", 403);
      return services.recovery.abort(req, clientIp);
    }
    if (req.method === "POST" && (path === "/v0/machine-sign-in/start" || path === "/v0/machine-sign-in/poll")) {
      const body = await smallJson(req);
      try {
        const raw = typeof body === "object" && JSON.parse(body.text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1) return reject("invalid", 400);
        const result = path.endsWith("/start") ? machineAuth.start(raw.device, clientIp) : machineAuth.poll(raw.poll);
        if (result.error) return reject(result.error, result.status);
        return json(result);
      } catch { return reject("invalid", 400); }
    }
    if (path === "/v0/join-announcements" && req.method === "POST") {
      const authorization = req.headers.get("Authorization");
      if (authorization?.startsWith("BosunMachine ")) {
        const token = authorization.slice("BosunMachine ".length);
        const binding = machineAuth.session(token);
        if (!binding) return reject("unauthorized", 401);
        return announce(req, binding.user, { ...binding, token });
      }
    }
    if (req.method === "GET" && path === "/admin/sign-in") return signIn(new URL(req.url).searchParams.get("machine") === "1");
    if (req.method === "GET" && path === "/admin/client.js") return serveClient();
    const session = await auth.api.getSession({ headers: req.headers });
    if (!session) {
      if (req.method === "GET" && path === "/admin/machine-sign-in") return redirect("/admin/sign-in?machine=1");
      return path === "/admin" && req.method === "GET" ? redirect("/admin/sign-in") : reject("unauthorized", 401);
    }
    const { user } = session;
    const account = await webAccount(user.id);
    if (account?.disabled) return reject("disabled", 403);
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
        const failure = machineAuth.approve(code ?? "", account.accountId, user.id);
        if (failure === "rate_limit") return reject(failure, 429);
        if (failure) return html('<h1>Invalid or expired code</h1><a href="/admin/machine-sign-in">Try again</a>');
        return html("<h1>CLI sign-in approved</h1><p>Return to the terminal and complete pairing with an existing Bosun client.</p>");
      }
    }
    if (path === "/v0/accounts") {
      if (req.method === "GET") {
        return json(account ? { ...account, sponsorOnline: await services.sponsorOnline(account.accountId),
          ...(services.recovery?.available() && { recoveryRotationV1: true, recoveryRotationAbortV1: true }),
        } : null);
      }
      if (req.method === "POST") {
        const origin = req.headers.get("Origin");
        if (origin && origin !== options.origin) return reject("forbidden", 403);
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

  return { fetch, ready };
}
