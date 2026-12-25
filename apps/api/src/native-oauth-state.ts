import type { Cluster } from "@bosun/cluster";
import { lua } from "@bosun/cluster";
import { credentialKey, StateCipher } from "./shared-state.ts";

export interface NativeOAuthSession { code: string; codeOnly: boolean; userId: string; email: string; cookie: string }
export type NativeOAuthPoll =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "error"; error: string }
  | { status: "ok"; session: NativeOAuthSession };

/** Finished native sign-ins that wait for the app to collect them. Each session is handed out at most once. */
export interface NativeOAuthStates {
  finish(state: string, session: NativeOAuthSession): Promise<void>;
  fail(state: string, error: string): Promise<void>;
  /** Takes the session behind a one-time code. A wrong code leaves it in place. */
  exchange(state: string, code: string): Promise<NativeOAuthSession | undefined>;
  poll(state: string): Promise<NativeOAuthPoll>;
}

const TTL_MS = 180_000;
const MAX_PENDING = 2_048;

export function localNativeOAuthStates(now: () => number): NativeOAuthStates {
  type Pending = { expiresAt: number } & ({ error: string } | { session: NativeOAuthSession });
  const pending = new Map<string, Pending>();
  function put(state: string, value: { error: string } | { session: NativeOAuthSession }) {
    const at = now();
    for (const [key, entry] of pending) if (entry.expiresAt <= at) pending.delete(key);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
    pending.set(state, { ...value, expiresAt: at + TTL_MS });
  }
  return {
    async finish(state, session) { put(state, { session }); },
    async fail(state, error) { put(state, { error }); },
    async exchange(state, code) {
      const entry = pending.get(state);
      if (!entry || entry.expiresAt <= now()) { pending.delete(state); return; }
      if (!("session" in entry) || entry.session.code !== code) return;
      pending.delete(state);
      return entry.session;
    },
    async poll(state) {
      const entry = pending.get(state);
      if (!entry) return { status: "pending" };
      const expired = entry.expiresAt <= now();
      if (!expired && "session" in entry && entry.session.codeOnly) return { status: "pending" };
      pending.delete(state);
      if (expired) return { status: "expired" };
      return "error" in entry ? { status: "error", error: entry.error } : { status: "ok", session: entry.session };
    },
  };
}

// An expired result stays for a while, so that a late poll learns that the attempt is over.
const put = lua(`
local t = redis.call('TIME')
local expires = t[1] * 1000 + math.floor(t[2] / 1000) + ARGV[4]
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'code', ARGV[1], 'codeOnly', ARGV[2], 'value', ARGV[3], 'expires', expires)
redis.call('PEXPIRE', KEYS[1], ARGV[4] * 4)
return 1`);
const exchange = lua(`
local t = redis.call('TIME')
local row = redis.call('HMGET', KEYS[1], 'code', 'value', 'expires')
if not row[1] or row[1] == '' or row[1] ~= ARGV[1] then return false end
redis.call('DEL', KEYS[1])
if tonumber(row[3]) <= t[1] * 1000 + math.floor(t[2] / 1000) then return false end
return row[2]`);
const poll = lua(`
local t = redis.call('TIME')
local row = redis.call('HMGET', KEYS[1], 'codeOnly', 'value', 'expires', 'code')
if not row[1] then return {'pending'} end
local expired = tonumber(row[3]) <= t[1] * 1000 + math.floor(t[2] / 1000)
if not expired and row[1] == '1' then return {'pending'} end
redis.call('DEL', KEYS[1])
if expired then return {'expired'} end
return {row[4] == '' and 'error' or 'ok', row[2]}`);

export function sharedNativeOAuthStates(cluster: Cluster, secret: string): NativeOAuthStates {
  const cipher = new StateCipher(secret, "native-oauth");
  const key = (state: string) => [cluster.link.key("oauth", credentialKey(state))];
  const store = (state: string, code: string, codeOnly: boolean, value: unknown) =>
    cluster.link.script(put, key(state), [code, codeOnly ? "1" : "0", cipher.seal(value, state), TTL_MS]);
  return {
    async finish(state, session) { await store(state, credentialKey(session.code), session.codeOnly, session); },
    async fail(state, error) { await store(state, "", false, error); },
    async exchange(state, code) {
      const value = await cluster.link.script<string | null>(exchange, key(state), [credentialKey(code)]);
      return value === null ? undefined : cipher.open<NativeOAuthSession>(value, state);
    },
    async poll(state) {
      const [status, value] = await cluster.link.script<[NativeOAuthPoll["status"], string]>(poll, key(state));
      if (status === "ok") return { status, session: cipher.open<NativeOAuthSession>(value, state) };
      if (status === "error") return { status, error: cipher.open<string>(value, state) };
      return { status };
    },
  };
}
