import { CoordinationError } from "@bosun/cluster";
import { decodeRelayAccessKey } from "@bosun/crypto";
import { isAccountId } from "@bosun/identity";
import { isRelayLoopback } from "@bosun/protocol";
import { parseBootstrapEmail } from "./accounts.ts";
import { envSetting, readSecretSetting } from "./config-env.ts";
import { parseWebOriginsEnv } from "./cors.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { parsePostgresPoolMax, parsePostgresPoolMode } from "./postgres.ts";
import { loadPushServiceFromEnv } from "./push/service.ts";
import { CLOUD_CONFIG_KEY, parseCloudTokens, type CloudConfigSource } from "./cloud-config.ts";
import { startRelay, type RelayOptions } from "./server.ts";
import { StoreIncompatibleError } from "./store.ts";
import { BLOB_UPLOAD_PATH, s3BlobObjects } from "./blobs.ts";
import { resendSender } from "./email-resend.ts";
import { readSecretFile } from "./secret-file.ts";
import { loadRelayPublicKeys } from "./relay-public-keys.ts";
import { configureStagingOtp, stagingOtpConfig } from "./staging-otp.ts";

// Better Auth also reads this environment flag independently of its options.
process.env.BETTER_AUTH_TELEMETRY = "false";

const stagingFixedOtp = configureStagingOtp(Bun.env);
const testerOtp = stagingFixedOtp ? stagingOtpConfig(
  envSetting(Bun.env, "BOSUN_API_FIXED_OTP_EMAILS", "BOSUN_ACCOUNT_FIXED_OTP_EMAILS"),
  await readSecretSetting("BOSUN_API_FIXED_OTP_FILE", "BOSUN_ACCOUNT_FIXED_OTP_FILE"),
  await readSecretSetting("BOSUN_API_FIXED_OTP_CLAIMS_FILE", "BOSUN_ACCOUNT_FIXED_OTP_CLAIMS_FILE"),
) : undefined;
const dev = Bun.env.BOSUN_SHARED_TOKEN_RELAY === "1";
const devToken = dev
  ? await readSecretSetting("BOSUN_API_DEV_TOKEN_FILE", "BOSUN_ACCOUNT_DEV_TOKEN_FILE")
  : undefined;
const secret = await readSecretFile("BETTER_AUTH_SECRET_FILE", true);
const origin = envSetting(Bun.env, "BOSUN_API_ORIGIN", "BOSUN_ACCOUNT_ORIGIN");
const registration = envSetting(Bun.env, "BOSUN_API_REGISTRATION", "BOSUN_ACCOUNT_REGISTRATION") ?? "invite";
const databaseUrl = await readSecretSetting("BOSUN_API_DATABASE_URL_FILE", "BOSUN_ACCOUNT_DATABASE_URL_FILE");
if (dev && !devToken) throw new Error("BOSUN_API_DEV_TOKEN_FILE (or BOSUN_ACCOUNT_DEV_TOKEN_FILE) is required in shared-token mode");
if (!dev && (!origin || !secret || !databaseUrl)) {
  throw new Error("API origin, Better Auth secret file and PostgreSQL URL file are required");
}
if (registration !== "closed" && registration !== "invite" && registration !== "open") {
  throw new Error("BOSUN_API_REGISTRATION must be closed, invite or open");
}
const bootstrapEmail = parseBootstrapEmail(
  envSetting(Bun.env, "BOSUN_API_BOOTSTRAP_EMAIL", "BOSUN_ACCOUNT_BOOTSTRAP_EMAIL"),
);
const pgPoolMode = parsePostgresPoolMode(
  envSetting(Bun.env, "BOSUN_API_PG_POOL_MODE", "BOSUN_ACCOUNT_PG_POOL_MODE"),
);
const pgPoolMax = parsePostgresPoolMax(
  envSetting(Bun.env, "BOSUN_API_PG_POOL_MAX", "BOSUN_ACCOUNT_PG_POOL_MAX"),
  pgPoolMode,
);
const clientId = stagingFixedOtp
  ? undefined
  : envSetting(Bun.env, "BOSUN_API_GITHUB_CLIENT_ID", "BOSUN_ACCOUNT_GITHUB_CLIENT_ID");
const clientSecret = stagingFixedOtp
  ? undefined
  : await readSecretSetting("BOSUN_API_GITHUB_CLIENT_SECRET_FILE", "BOSUN_ACCOUNT_GITHUB_CLIENT_SECRET_FILE");
if (!!clientId !== !!clientSecret) throw new Error("Both GitHub OAuth settings are required");
const googleClientId = stagingFixedOtp
  ? undefined
  : envSetting(Bun.env, "BOSUN_API_GOOGLE_CLIENT_ID", "BOSUN_ACCOUNT_GOOGLE_CLIENT_ID");
const googleClientSecret = stagingFixedOtp
  ? undefined
  : await readSecretSetting("BOSUN_API_GOOGLE_CLIENT_SECRET_FILE", "BOSUN_ACCOUNT_GOOGLE_CLIENT_SECRET_FILE");
if (!!googleClientId !== !!googleClientSecret) throw new Error("Both Google OAuth settings are required");
const emailKey = await readSecretFile("RESEND_API_KEY_FILE");
const emailFrom = envSetting(Bun.env, "BOSUN_API_EMAIL_FROM", "BOSUN_ACCOUNT_EMAIL_FROM");
if (!!emailKey !== !!emailFrom) throw new Error("Both email settings are required");
const sendEmail = emailKey && emailFrom ? resendSender({ apiKey: emailKey, from: emailFrom }) : undefined;

let relayTransport: RelayOptions["relayTransport"];
const configuredKeysPath = envSetting(Bun.env, "BOSUN_API_RELAY_PUBLIC_KEYS_FILE", "BOSUN_ACCOUNT_RELAY_PUBLIC_KEYS_FILE");
if (envSetting(Bun.env, "BOSUN_API_RELAY_TRANSPORT", "BOSUN_ACCOUNT_RELAY_TRANSPORT") === "1") {
  const live = Bun.env.BOSUN_LIVE_RELAY_ORIGIN;
  const kid = envSetting(Bun.env, "BOSUN_API_SIGNING_KID", "BOSUN_ACCOUNT_SIGNING_KID");
  const signing = await readSecretSetting("BOSUN_API_SIGNING_KEY_FILE", "BOSUN_ACCOUNT_SIGNING_KEY_FILE");
  if (!origin || !live || !kid || !signing) {
    throw new Error("Split routing requires API origin, relay origin, signing key and key ID");
  }
  if (!/^[\u0021-\u007e]{1,128}$/.test(kid)) throw new Error("Invalid relay signing key ID");
  const relayOrigin = URL.parse(live);
  if (relayOrigin?.origin !== live || (relayOrigin.protocol !== "wss:" &&
      !(relayOrigin.protocol === "ws:" && isRelayLoopback(relayOrigin.hostname))) || live === origin.replace(/^http/, "ws")) {
    throw new Error("Live relay must use a distinct canonical WSS or loopback WS origin");
  }
  const publicKeys = configuredKeysPath === undefined ? undefined : await loadRelayPublicKeys(configuredKeysPath).catch(() => {
    throw new Error("Unable to load API relay verification keys");
  });
  relayTransport = {
    issuer: origin, origin: live, kid, signingKey: decodeRelayAccessKey(signing),
    ...(publicKeys && { publicKeys }),
  };
}
const redisUrl = await readSecretFile("BOSUN_API_REDIS_URL_FILE") ?? (Bun.env.BOSUN_API_REDIS_URL?.trim() || undefined);
if (redisUrl && !databaseUrl) throw new Error("Several replicas (BOSUN_API_REDIS_URL_FILE) require PostgreSQL");
const redisPrefix = Bun.env.BOSUN_API_REDIS_PREFIX?.trim() || undefined;
const shutdownDelay = Bun.env.BOSUN_API_SHUTDOWN_DELAY_SECONDS ?? (redisUrl ? "5" : "0");
if (!/^\d{1,3}$/.test(shutdownDelay)) throw new Error("BOSUN_API_SHUTDOWN_DELAY_SECONDS must be a whole number of seconds");
const maxConnections = Bun.env.BOSUN_API_MAX_CONNECTIONS;
if (maxConnections !== undefined && !/^[1-9]\d{0,5}$/.test(maxConnections)) {
  throw new Error("BOSUN_API_MAX_CONNECTIONS must be a positive whole number");
}
const messagesPerSecond = Bun.env.BOSUN_API_MESSAGES_PER_SECOND;
if (messagesPerSecond !== undefined && !/^[1-9]\d{0,5}$/.test(messagesPerSecond)) {
  throw new Error("BOSUN_API_MESSAGES_PER_SECOND must be a positive whole number");
}
const pairIpHeader = Bun.env.BOSUN_TRUSTED_IP_HEADER;
const bucket = Bun.env.S3_BUCKET;
const uploadBaseOrigin = origin ?? (dev ? `http://127.0.0.1:${Number(Bun.env.PORT ?? 3000)}` : undefined);
const uploadOriginUrl = uploadBaseOrigin ? URL.parse(uploadBaseOrigin) : null;
const allowInsecureUploadOrigin = dev && uploadOriginUrl?.protocol === "http:" && isRelayLoopback(uploadOriginUrl.hostname);
if (bucket && (!uploadOriginUrl || (uploadOriginUrl.protocol !== "https:" && !allowInsecureUploadOrigin))) {
  throw new Error("Attachment storage requires an HTTPS BOSUN_API_ORIGIN (or BOSUN_ACCOUNT_ORIGIN)");
}
const accessKeyId = bucket && (await readSecretFile("S3_ACCESS_KEY_ID_FILE") ?? Bun.env.S3_ACCESS_KEY_ID?.trim());
const secretAccessKey = bucket && (await readSecretFile("S3_SECRET_ACCESS_KEY_FILE") ?? Bun.env.S3_SECRET_ACCESS_KEY?.trim());
const sessionToken = bucket && (await readSecretFile("S3_SESSION_TOKEN_FILE") ?? Bun.env.S3_SESSION_TOKEN?.trim());
if (bucket && (!accessKeyId || !secretAccessKey)) throw new Error("Attachment storage requires mounted S3 credential files");
const s3ProviderRaw = Bun.env.S3_PROVIDER?.trim().toLowerCase();
if (s3ProviderRaw && s3ProviderRaw !== "aws" && s3ProviderRaw !== "cloudflare" && s3ProviderRaw !== "minio" && s3ProviderRaw !== "custom") {
  throw new Error("S3_PROVIDER must be aws, cloudflare, minio or custom");
}
const s3Provider = s3ProviderRaw as "aws" | "cloudflare" | "minio" | "custom" | undefined;
const s3ForcePathStyleEnv = Bun.env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
const s3ForcePathStyle = s3ForcePathStyleEnv === "1" || s3ForcePathStyleEnv === "true"
  ? true
  : s3ForcePathStyleEnv === "0" || s3ForcePathStyleEnv === "false"
    ? false
    : undefined;
const cloudflareAccountId = Bun.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const cloudflareJurisdictionRaw = Bun.env.CLOUDFLARE_JURISDICTION?.trim().toLowerCase();
const cloudflareJurisdiction = cloudflareJurisdictionRaw === "eu" || cloudflareJurisdictionRaw === "fedramp"
  ? cloudflareJurisdictionRaw
  : undefined;

const hereNowKey = await readSecretFile("BOSUN_API_HERENOW_KEY_FILE") ?? (Bun.env.BOSUN_API_HERENOW_KEY?.trim() || undefined);
if (hereNowKey && !/^[A-Za-z0-9_-]{16,256}$/.test(hereNowKey)) throw new Error("BOSUN_API_HERENOW_KEY is not an API key of here.now");
if (hereNowKey && !bucket) throw new Error("Websites on here.now require attachment storage (S3_BUCKET)");

// Only an API that holds a token of Berth offers machines there. Who can have them is in its settings.
const berthTokens = await readSecretFile("BOSUN_API_BERTH_TOKENS_FILE") ?? (Bun.env.BOSUN_API_BERTH_TOKENS?.trim() || undefined);
const cloudTokens = berthTokens ? parseCloudTokens(berthTokens) : undefined;
const cloudConfigFile = Bun.env.BOSUN_API_CLOUD_CONFIG_FILE?.trim();
const { BERTH_CONFIG_URL: berthConfigUrl, BERTH_CONFIG_TOKEN: berthConfigToken } = Bun.env;
const cloudConfig: CloudConfigSource | undefined = cloudConfigFile ? { file: cloudConfigFile }
  : berthConfigUrl && berthConfigToken ? { url: berthConfigUrl, token: berthConfigToken } : undefined;
if (cloudTokens && !cloudConfig) {
  throw new Error(`Cloud machines need the settings "${CLOUD_CONFIG_KEY}" from Berth Config or BOSUN_API_CLOUD_CONFIG_FILE`);
}

const parsedApiOrigin = origin ? URL.parse(origin) : null;
const allowLoopbackWebOrigins = dev || (parsedApiOrigin !== null && isRelayLoopback(parsedApiOrigin.hostname));
const webOrigins = parseWebOriginsEnv(Bun.env.BOSUN_WEB_ORIGINS, { allowLoopbackHttp: allowLoopbackWebOrigins });
// Production and runtime push endpoints never allow loopback targets (test injection only).
const push = await loadPushServiceFromEnv(Bun.env);

const restorePath = envSetting(Bun.env, "BOSUN_API_POSTGRES_RESTORE_JOURNAL_FILE", "BOSUN_ACCOUNT_POSTGRES_RESTORE_JOURNAL_FILE");
const restoreHash = envSetting(Bun.env, "BOSUN_API_POSTGRES_RESTORE_JOURNAL_SHA256", "BOSUN_ACCOUNT_POSTGRES_RESTORE_JOURNAL_SHA256");
const restoring = restorePath !== undefined || restoreHash !== undefined;
const restore = restorePath && restoreHash ? { path: restorePath, sha256: restoreHash } : undefined;
const deletionAccounts = envSetting(Bun.env, "BOSUN_API_THREAD_DELETION_ACCOUNTS", "BOSUN_ACCOUNT_THREAD_DELETION_ACCOUNTS")?.trim();
const recoveryCheckpointPath = envSetting(Bun.env, "BOSUN_API_RECOVERY_CHECKPOINT_FILE", "BOSUN_ACCOUNT_RECOVERY_CHECKPOINT_FILE");
if (recoveryCheckpointPath !== undefined && (!databaseUrl || !recoveryCheckpointPath)) {
  throw new Error("Recovery rotation requires PostgreSQL and a provisioned recovery checkpoint file");
}
const threadDeletionAccounts = deletionAccounts ? deletionAccounts.split(",").map(id => id.trim()) : [];
if (threadDeletionAccounts.some(id => !isAccountId(id))) {
  throw new Error("BOSUN_API_THREAD_DELETION_ACCOUNTS must contain comma-separated account IDs");
}
const sqlitePath = envSetting(Bun.env, "BOSUN_API_SQLITE_PATH", "BOSUN_ACCOUNT_SQLITE_PATH") ?? ":memory:";
const metaPrune = envSetting(Bun.env, "BOSUN_API_META_PRUNE", "BOSUN_ACCOUNT_META_PRUNE") === "1";

let relay: ReturnType<typeof startRelay> | Awaited<ReturnType<typeof startPostgresAccount>>;
try {
  if (restoring && (!databaseUrl || !restore)) {
    throw new Error("PostgreSQL restore requires the database URL, journal file and SHA-256");
  }
  const options: RelayOptions = {
    port: Number(Bun.env.PORT ?? 3000),
    dbPath: sqlitePath,
    metrics: dev,
    ...(dev && { hostname: "127.0.0.1" }),
    ...(devToken ? { devToken } : {}),
    ...(origin ? { origin: origin.replace(/^http/, "ws") } : {}),
    ...(webOrigins.length > 0 && { webOrigins }),
    ...(origin && secret ? {
      accountAuth: {
        origin, secret, registration, stagingFixedOtp,
        ...(bootstrapEmail !== undefined && { bootstrapEmail }),
        ...(webOrigins.length > 0 && { webOrigins }),
        ...(testerOtp && { testerOtp }),
        ...(sendEmail ? { sendEmail } : {}),
        ...(clientId && clientSecret ? { github: { clientId, clientSecret } } : {}),
        ...(googleClientId && googleClientSecret ? { google: { clientId: googleClientId, clientSecret: googleClientSecret } } : {}),
      },
    } : {}),
    ...(push && { push }),
    ...(hereNowKey && { websites: { apiKey: hereNowKey, log: (entry: Record<string, unknown>) => console.log(JSON.stringify(entry)) } }),
    ...(cloudTokens && cloudConfig && {
      cloudMachines: { tokens: cloudTokens, config: cloudConfig, log: (entry: Record<string, unknown>) => console.log(JSON.stringify(entry)) },
    }),
    metaPrune,
    shutdownDelayMs: Number(shutdownDelay) * 1000,
    ...(maxConnections !== undefined && { maxConnections: Number(maxConnections) }),
    ...(messagesPerSecond !== undefined && { messagesPerSecond: Number(messagesPerSecond), messageBurst: Number(messagesPerSecond) * 2 }),
    ...(threadDeletionAccounts.length && { threadDeletionAccounts: new Set(threadDeletionAccounts) }),
    ...(recoveryCheckpointPath !== undefined && { recoveryCheckpointPath }),
    ...(pairIpHeader ? { pairIpHeader } : {}),
    ...(relayTransport && { relayTransport }),
    ...(bucket && uploadBaseOrigin && accessKeyId && secretAccessKey ? {
      blobs: {
        uploadUrl: new URL(BLOB_UPLOAD_PATH, uploadBaseOrigin).href,
        ...(allowInsecureUploadOrigin && { allowInsecureUploadUrl: true }),
        objects: s3BlobObjects({
          bucket, accessKeyId, secretAccessKey,
          ...(sessionToken && { sessionToken }),
          ...(Bun.env.S3_ENDPOINT && { endpoint: Bun.env.S3_ENDPOINT }),
          ...(Bun.env.S3_REGION && { region: Bun.env.S3_REGION }),
          ...(s3Provider && { provider: s3Provider }),
          ...(s3ForcePathStyle !== undefined && { forcePathStyle: s3ForcePathStyle }),
          ...(cloudflareAccountId && { cloudflareAccountId }),
          ...(cloudflareJurisdiction && { cloudflareJurisdiction }),
          ...(allowInsecureUploadOrigin && Bun.env.S3_ENDPOINT?.startsWith("http://") && { allowInsecureUrl: true }),
        }),
        ...(Bun.env.BOSUN_BLOB_QUOTA_BYTES && { quotaBytes: Number(Bun.env.BOSUN_BLOB_QUOTA_BYTES) }),
        ...(Bun.env.BOSUN_BLOB_RETENTION_DAYS && { retentionMs: Number(Bun.env.BOSUN_BLOB_RETENTION_DAYS) * 86_400_000 }),
      },
    } : {}),
  };
  if (databaseUrl !== undefined) {
    relay = await startPostgresAccount(options, databaseUrl, restore, {
      poolMode: pgPoolMode, poolMax: pgPoolMax,
      ...(redisUrl && { cluster: { url: redisUrl, ...(redisPrefix && { prefix: redisPrefix }) } }),
      onStartupWait() { console.log(JSON.stringify({ ev: "waiting_for_postgres" })); },
      onServingChange(serving) { console.log(JSON.stringify({ ev: serving ? "serving_started" : "serving_taken_over" })); },
    });
  } else {
    relay = startRelay(options);
  }
  await relay.ready;
} catch (e) {
  if (databaseUrl !== undefined || restoring) {
    console.error(JSON.stringify({
      ev: e instanceof CoordinationError ? "redis_startup_failed" : restoring ? "postgres_restore_startup_failed" : "postgres_startup_failed",
    }));
    process.exit(2);
  }
  if (!(e instanceof StoreIncompatibleError)) throw e;
  // Counts only. The development database is left untouched.
  console.error(JSON.stringify({ ev: "store_incompatible", ...e.detail, action: "check the development SQLite format" }));
  process.exit(2);
}
console.log(JSON.stringify({ ev: "listening", port: relay.port, replicas: redisUrl !== undefined, attachments: Boolean(bucket) }));
// Text works without storage, so a setting that is misnamed or empty would otherwise go unnoticed. Names only, never values.
const unusedStorageSettings = bucket ? [] : Object.keys(Bun.env).filter(name => name.startsWith("S3_")).sort();
if (unusedStorageSettings.length > 0) {
  console.warn(JSON.stringify({ ev: "attachment_storage_off", reason: "S3_BUCKET is empty", settings: unusedStorageSettings }));
}
let readingRelayKeys = false;
let shuttingDown = false;
const reloadRelayKeys = relayTransport && configuredKeysPath !== undefined ? setInterval(async () => {
  if (readingRelayKeys) return;
  readingRelayKeys = true;
  try {
    const keys = await loadRelayPublicKeys(configuredKeysPath);
    if (!shuttingDown) relay.replaceRelayKeys(keys);
  } catch {
    // An invalid or transiently missing file leaves the last valid set active.
  } finally {
    readingRelayKeys = false;
  }
}, 1000) : undefined;
reloadRelayKeys?.unref();
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(reloadRelayKeys);
  void relay.stop().then(
    () => process.exit(0),
    () => { console.error(JSON.stringify({ ev: "shutdown_failed" })); process.exit(1); },
  );
});
