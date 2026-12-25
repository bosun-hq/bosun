import { decodeRelayAccessKey } from "@bosun/crypto";
import { startLiveRelay } from "./server.ts";
import { limitsFromEnv } from "./limits.ts";

const legacyKeys = ["BOSUN_RELAY_DATABASE_URL", "BOSUN_RELAY_DB", "BOSUN_RELAY_ORIGIN", "BETTER_AUTH_SECRET"];
const suppliedLegacyKeys = legacyKeys.filter(key => Object.hasOwn(Bun.env, key));
if (suppliedLegacyKeys.length) {
  throw new Error(`Live relay does not run the legacy account service. Remove legacy variables: ${suppliedLegacyKeys.join(", ")}`);
}

const apiOrigin = Bun.env.BOSUN_API_ORIGIN;
const legacyAccountOrigin = Bun.env.BOSUN_ACCOUNT_ORIGIN;
if (apiOrigin !== undefined && legacyAccountOrigin !== undefined && apiOrigin !== legacyAccountOrigin) {
  throw new Error("Conflicting settings for BOSUN_API_ORIGIN and BOSUN_ACCOUNT_ORIGIN; set only BOSUN_API_ORIGIN");
}
const issuer = apiOrigin ?? legacyAccountOrigin;
const origin = Bun.env.BOSUN_LIVE_RELAY_ORIGIN;
const path = Bun.env.BOSUN_RELAY_PUBLIC_KEYS_FILE;
if (!issuer || !origin || !path) throw new Error("API origin, live relay origin and public keys file are required");

async function loadKeys(path: string) {
  const file = Bun.file(path);
  if (file.size > 16_384) throw new Error("Key file too large");
  const raw: unknown = JSON.parse(await file.text());
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid key set");
  return new Map(Object.entries(raw).map(([kid, value]) => {
    if (!/^[\u0021-\u007e]{1,128}$/.test(kid) || typeof value !== "string") throw new Error("Invalid public key entry");
    return [kid, decodeRelayAccessKey(value)];
  }));
}

/** The URL can hold a password, so it normally comes from a mounted file. */
async function loadRedisUrl(url: string | undefined, path: string | undefined) {
  if (url !== undefined && path !== undefined) throw new Error("Set only one of BOSUN_RELAY_REDIS_URL and BOSUN_RELAY_REDIS_URL_FILE");
  if (path === undefined) return url;
  const text = await Bun.file(path).text().catch(() => "");
  if (!text.trim()) throw new Error("Unable to read the mounted file configured by BOSUN_RELAY_REDIS_URL_FILE");
  return text.trim();
}

const keys = await loadKeys(path).catch(() => { throw new Error("Unable to load live relay verification keys"); });
const redisUrl = await loadRedisUrl(Bun.env.BOSUN_RELAY_REDIS_URL, Bun.env.BOSUN_RELAY_REDIS_URL_FILE);
const shutdownDelay = Bun.env.BOSUN_RELAY_SHUTDOWN_DELAY_SECONDS ?? (redisUrl ? "5" : "0");
if (!/^\d{1,3}$/.test(shutdownDelay)) throw new Error("Invalid BOSUN_RELAY_SHUTDOWN_DELAY_SECONDS");
const redisPrefix = Bun.env.BOSUN_RELAY_REDIS_PREFIX;
const trustedIpHeader = Bun.env.BOSUN_TRUSTED_IP_HEADER;
const relay = await startLiveRelay({ issuer, origin, keys, port: Number(Bun.env.PORT ?? 3000),
  limits: limitsFromEnv(Bun.env), shutdownDelayMs: Number(shutdownDelay) * 1000,
  ...(redisUrl && { cluster: { url: redisUrl, ...(redisPrefix && { prefix: redisPrefix }) } }),
  ...(trustedIpHeader && { trustedIpHeader }) });

let reading = false;
let stopped = false;
const reload = setInterval(async () => {
  if (reading) return;
  reading = true;
  try {
    const updated = await loadKeys(path);
    if (!stopped) relay.replaceKeys(updated);
  } catch {
    // Invalid or transiently missing files leave the last valid set active.
  } finally {
    reading = false;
  }
}, 1000);
reload.unref();

function stop() {
  if (stopped) return;
  stopped = true;
  clearInterval(reload);
  void relay.stop().catch(() => { process.exitCode = 1; });
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
