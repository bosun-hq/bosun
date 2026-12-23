// Push routing reads closed headers and forwards opaque signed progress snapshots.
import { sql } from "drizzle-orm";
import { ed25519Verify } from "@bosun/crypto";
import {
  activityRowContext, activityRowSigningBytes, ACTIVITY_BUNDLE_BUCKETS, isDeviceId, isPushKind, isPushTime,
  isFcmToken, isPushToken, isWebPushAuth, isWebPushEndpoint, isWebPushP256dh, MAX_ACTIVITY_ROW_BYTES, MAX_PUSH_TARGETS,
  PUSH_CLOCK_SKEW_MS, PUSH_ROW_LEASE_MS, pushBytes, verifyActivityKey,
  type AccountPushKind, type ActivityKey, type ActivityTarget, type AnyPushKind, type DeviceList, type PushDelivery,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { PgStore } from "./pg-store.ts";
import { Store } from "./store.ts";

export const PUSH_OPERATIONS = new Set([
  "push_register", "push_register_fcm", "push_register_web", "push_targets", "push_notify", "push_activity",
]);
type Retryable = "retry" | { retryAfterMs: number };
export type GatewayResult = "accepted" | "invalid_token" | "rejected" | Retryable;
export type PushGateway = (delivery: PushDelivery) => Promise<GatewayResult>;
const MAX_REGISTRATIONS = MAX_PUSH_TARGETS;
const MAX_ROWS = 64;
const WAKE_WINDOW_MS = 60_000;
const WAKE_DEDUPE_MS = 86_400_000;
const MAX_WAKES_PER_ACCOUNT = 32;
const MAX_DELIVERING = 16;
const MAX_ATTEMPTS = 3;
const RETRY_WINDOW_MS = 120_000;
const AMBIGUOUS_START_MS = 120_000;
const DELIVERY_INTERVAL_MS = 5_000;
const REQUESTS_PER_MINUTE = { push_register: 12, push_targets: 30, push_activity: 240, push_notify: 8 };
const schemas = [
  `CREATE TABLE IF NOT EXISTS push_registrations (
    account TEXT NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (account, device)
  )`,
  `CREATE TABLE IF NOT EXISTS push_token_owners (
    token TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS push_token_device ON push_token_owners (account, device)`,
  `CREATE TABLE IF NOT EXISTS push_wake_dedupe (
    account TEXT NOT NULL, writer TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, at BIGINT NOT NULL,
    PRIMARY KEY (account, writer, kind, id)
  )`,
  `CREATE INDEX IF NOT EXISTS push_wake_expiry ON push_wake_dedupe (at)`,
];
class TokenInUse extends Error {}

type Registration = {
  provider?: "fcm" | "web";
  notification: string | null;
  webPush?: { p256dh: string; auth: string } | null;
  activity: (ActivityKey & { token: string }) | null;
  update: string | null;
  activityFence: number;
};
type Row = { writer: string; active: boolean; alert: boolean; at: number; sealed: string };
type ActivityDelivery = Extract<PushDelivery, { kind: "activity" }>;
type WakeDelivery = Exclude<PushDelivery, ActivityDelivery>;
type Retry = { attempts: number; expires: number; next: number };
type Wake = {
  /** Machine device ID for machine-originated notices; null for account-service notices (e.g. device_join). */
  writer: string | null;
  recipient: string;
  delivery: WakeDelivery;
  retry: Retry;
  sending: boolean;
};
type Activity = {
  account: string;
  device: string;
  key: string;
  rows: Map<string, Row>;
  acceptedStart: boolean;
  rotating: Map<string, number>;
  last: { token: string; sealed: string } | undefined;
  pending: { delivery: ActivityDelivery; retry: Retry } | undefined;
  sendAfter: number;
};
type AccountState = { enabled: boolean; list: DeviceList };
type AccountActor = <T>(account: string, run: (state: AccountState) => T | Promise<T>) => Promise<T>;

const retryUntil = (expires: number): Retry => ({ attempts: 0, expires, next: 0 });
const readyToSend = (retry: Retry, now: number) =>
  retry.attempts < MAX_ATTEMPTS && retry.next <= now && now < retry.expires;

function backOff(retry: Retry, result: Retryable, now: number, delay = 0, fullJitter = false) {
  const wait = typeof result === "object" ? result.retryAfterMs : delay;
  const exponential = DELIVERY_INTERVAL_MS * 2 ** (retry.attempts - 1);
  retry.next = now + Math.max(wait, fullJitter ? Math.floor(Math.random() * exponential) : exponential);
}

const empty = (): Registration => ({ notification: null, activity: null, update: null, activityFence: 0 });
const obj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const tokenOrNull = (value: unknown): value is string | null => value === null || isPushToken(value);
const fields = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const activeRole = (list: DeviceList, device: string, role: "client" | "machine") =>
  list.isActive(device) && list.get(device)?.role === role;
const liveRegistration = (list: DeviceList, device: string, state: Registration, now: number) =>
  activeRole(list, device, "client") && (!!state.notification || !!state.activity && state.activity.expires > now);

type Replacement = Omit<Registration, "activityFence">;

function parseRegistration(message: Record<string, unknown>): Replacement | null {
  if (!fields(message, ["v", "t", "notification", "activity", "update"])) return null;
  const { notification, activity, update } = message;
  if (!tokenOrNull(notification) || !tokenOrNull(update)) return null;
  if (activity === null) return update === null ? { notification, activity, update } : null;
  if (!obj(activity) || !fields(activity, ["token", "key", "issued", "expires", "sig"])) return null;
  const { token, key, issued, expires, sig } = activity;
  if (!isPushToken(token) || typeof key !== "string" || !isPushTime(issued) ||
      !isPushTime(expires) || typeof sig !== "string") return null;
  return { notification, activity: { token, key, issued, expires, sig }, update };
}

function parseFcmRegistration(message: Record<string, unknown>): Replacement | null {
  if (!fields(message, ["v", "t", "token", "notices", "activity"])) return null;
  const { token, notices, activity } = message;
  const empty = { provider: "fcm", notification: null, activity: null, update: null } as const;
  if (token === null) return notices === false && activity === null ? empty : null;
  if (!isFcmToken(token) || typeof notices !== "boolean") return null;
  if (activity === null) return notices ? { ...empty, notification: token } : null;
  if (!obj(activity) || !fields(activity, ["key", "issued", "expires", "sig"])) return null;
  const { key, issued, expires, sig } = activity;
  if (typeof key !== "string" || !isPushTime(issued) || !isPushTime(expires) || typeof sig !== "string") return null;
  return { ...empty, notification: notices ? token : null, activity: { token, key, issued, expires, sig } };
}

function parseWebRegistration(message: Record<string, unknown>, allowLoopback: boolean): Replacement | null {
  if (!fields(message, ["v", "t", "subscription"])) return null;
  const { subscription } = message;
  const cleared = { provider: "web", notification: null, webPush: null, activity: null, update: null } as const;
  if (subscription === null) return cleared;
  if (!obj(subscription) || !fields(subscription, ["endpoint", "p256dh", "auth"])) return null;
  const { endpoint, p256dh, auth } = subscription;
  if (!isWebPushEndpoint(endpoint, { allowLoopback }) || !isWebPushP256dh(p256dh) || !isWebPushAuth(auth)) return null;
  return { ...cleared, notification: endpoint, webPush: { p256dh, auth } };
}

function wakeDelivery(state: Registration, kind: AnyPushKind): WakeDelivery | null {
  if (!state.notification) return null;
  if (state.provider === "web") {
    if (!state.webPush) return null;
    return {
      provider: "web",
      endpoint: state.notification,
      p256dh: state.webPush.p256dh,
      auth: state.webPush.auth,
      kind,
    };
  }
  return { token: state.notification, kind, ...(state.provider && { provider: state.provider }) };
}

function wakeMatchesState(delivery: WakeDelivery, state?: Registration): boolean {
  if (!state || state.provider !== delivery.provider) return false;
  if (delivery.provider === "web") {
    return state.notification === delivery.endpoint &&
      state.webPush?.p256dh === delivery.p256dh &&
      state.webPush?.auth === delivery.auth;
  }
  return state.notification === delivery.token;
}

export class RelayPush {
  readonly ready: Promise<void>;
  private readonly activities = new Map<string, Activity>();
  private readonly activitiesByAccount = new Map<string, Set<string>>();
  private readonly activityInFlight = new Set<string>();
  private readonly wakes = new Map<string, Set<Wake>>();
  private readonly budgets = new Map<string, { start: number; count: number }>();
  private readonly accountPushCooldown = new Map<string, number>();
  private time = 0;
  private delivering = 0;

  constructor(
    private readonly store: Store | PgStore,
    private readonly gateway: PushGateway,
    private readonly now: () => number,
    private readonly withAccount: AccountActor,
    private readonly track: (work: Promise<void>) => void,
    private readonly fcmEnabled = false,
    private readonly webEnabled = false,
    private readonly allowLoopbackWebEndpoint = false,
  ) {
    this.ready = this.initialize();
  }

  private providerEnabled(provider?: "fcm" | "web"): boolean {
    if (!provider) return true;
    return provider === "fcm" ? this.fcmEnabled : this.webEnabled;
  }

  private async initialize() {
    if (this.store instanceof Store) for (const schema of schemas) this.store.db.run(schema);
    // The device-list commit is durable before token cleanup. Recover that gap before
    // accepting any registrations, including a token reclaim from a different account.
    const owners = this.store instanceof PgStore
      ? await this.store.db.execute<{ account: string; device: string }>(
        sql`SELECT DISTINCT account, device FROM push_token_owners ORDER BY account`)
      : this.store.db.query<{ account: string; device: string }, []>(
        "SELECT DISTINCT account, device FROM push_token_owners ORDER BY account").all();
    const devices = new Map<string, string[]>();
    for (const { account, device } of owners) {
      if (!devices.has(account)) devices.set(account, []);
      devices.get(account)!.push(device);
    }
    for (const [account, ids] of devices) await this.withAccount(account, async ({ list }) => {
      for (const device of ids) if (!list.isActive(device)) await this.clearRevoked(account, device);
    });
  }

  private async registration(account: string, device: string): Promise<Registration | undefined> {
    const row = this.store instanceof PgStore
      ? (await this.store.db.execute<{ state: string }>(
        sql`SELECT state FROM push_registrations WHERE account = ${account} AND device = ${device}`))[0]
      : this.store.db.query<{ state: string }, [string, string]>(
        "SELECT state FROM push_registrations WHERE account = ? AND device = ?").get(account, device);
    return row ? JSON.parse(row.state) as Registration : undefined;
  }

  private async registrations(account: string): Promise<Map<string, Registration>> {
    const rows = this.store instanceof PgStore
      ? await this.store.db.execute<{ device: string; state: string }>(
        sql`SELECT device, state FROM push_registrations WHERE account = ${account} ORDER BY device`)
      : this.store.db.query<{ device: string; state: string }, [string]>(
        "SELECT device, state FROM push_registrations WHERE account = ? ORDER BY device").all(account);
    return new Map(rows.map(({ device, state }) => [device, JSON.parse(state) as Registration]));
  }

  private async save(account: string, device: string, state: Registration): Promise<boolean> {
    const body = JSON.stringify(state);
    const candidates = [state.notification, state.activity?.token, state.update].filter((token): token is string => !!token);
    const unique = new Set(candidates);
    if (!state.provider && unique.size !== candidates.length) return false;
    // Legacy APNs ownership keys are unchanged. FCM and Web Push use isolated namespaces.
    const tokens = [...unique].map(token =>
      state.provider === "fcm" ? `fcm:${token}`
        : state.provider === "web" ? `web:${token}`
        : token,
    );
    try {
      if (this.store instanceof PgStore) {
        await this.store.db.transaction(async tx => {
          await tx.execute(sql`DELETE FROM push_token_owners WHERE account = ${account} AND device = ${device}`);
          for (const token of tokens.slice().sort()) {
            const inserted = await tx.execute(sql`INSERT INTO push_token_owners VALUES (${token}, ${account}, ${device})
              ON CONFLICT DO NOTHING RETURNING token`);
            if (!inserted.length) throw new TokenInUse();
          }
          await tx.execute(sql`INSERT INTO push_registrations VALUES (${account}, ${device}, ${body})
            ON CONFLICT(account, device) DO UPDATE SET state = excluded.state`);
        });
      } else {
        const { db } = this.store;
        db.transaction(() => {
          db.query("DELETE FROM push_token_owners WHERE account = ? AND device = ?").run(account, device);
          for (const token of tokens) {
            if (!db.query("INSERT INTO push_token_owners VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING token")
              .get(token, account, device)) throw new TokenInUse();
          }
          db.query(`INSERT INTO push_registrations VALUES (?, ?, ?)
            ON CONFLICT(account, device) DO UPDATE SET state = excluded.state`).run(account, device, body);
        })();
      }
      return true;
    } catch (error) {
      if (error instanceof TokenInUse) return false;
      throw error;
    }
  }

  async hasNotificationTargets(account: string, list: DeviceList, excludeDevice?: string): Promise<boolean> {
    const registered = await this.registrations(account);
    for (const [device, state] of registered) {
      if (device === excludeDevice) continue;
      if (state.notification && this.providerEnabled(state.provider) &&
          (state.provider !== "web" || state.webPush) && activeRole(list, device, "client")) {
        return true;
      }
    }
    return false;
  }

  /** Account-service push (e.g. device_join wake, account_recovery alert) with per-account 15s cooldown and zero plaintext payload. */
  async notifyAccountClients(
    account: string, list: DeviceList, kind: AccountPushKind, excludeDevice?: string,
  ): Promise<number> {
    const now = this.now();
    const cooldownKey = `${account}/${kind}`;
    const last = this.accountPushCooldown.get(cooldownKey);
    const inCooldown = last !== undefined && now - last < 15_000;
    // Reserve cooldown synchronously before awaiting registrations to prevent concurrent burst bypass.
    if (!inCooldown) this.accountPushCooldown.set(cooldownKey, now);
    const registered = await this.registrations(account);
    let reachable = 0;
    const targets: Array<[string, Registration, WakeDelivery]> = [];
    for (const [recipient, state] of registered) {
      if (recipient === excludeDevice) continue;
      if (!this.providerEnabled(state.provider) || !activeRole(list, recipient, "client")) continue;
      const delivery = wakeDelivery(state, kind);
      if (!delivery) continue;
      reachable++;
      targets.push([recipient, state, delivery]);
    }
    if (!reachable) {
      if (!inCooldown) {
        if (last === undefined) this.accountPushCooldown.delete(cooldownKey);
        else this.accountPushCooldown.set(cooldownKey, last);
      }
      return 0;
    }
    if (inCooldown) return reachable;
    for (const [recipient, state, delivery] of targets) {
      const wake: Wake = {
        writer: null, recipient,
        delivery,
        retry: retryUntil(now + RETRY_WINDOW_MS), sending: false,
      };
      if (!this.wakes.has(account)) this.wakes.set(account, new Set());
      this.wakes.get(account)!.add(wake);
      this.deliverWake(account, wake, list, state);
    }
    return reachable;
  }

  private setActivity(id: string, activity: Activity) {
    this.activities.set(id, activity);
    let ids = this.activitiesByAccount.get(activity.account);
    if (!ids) {
      ids = new Set();
      this.activitiesByAccount.set(activity.account, ids);
    }
    ids.add(id);
  }

  private deleteActivity(id: string) {
    const existing = this.activities.get(id);
    if (!existing) return;
    this.activities.delete(id);
    const ids = this.activitiesByAccount.get(existing.account);
    if (ids) {
      ids.delete(id);
      if (!ids.size) this.activitiesByAccount.delete(existing.account);
    }
  }

  async revoke(account: string, device: string): Promise<void> {
    this.deleteActivity(`${account}/${device}`);
    this.dropWakes(account, wake => wake.writer === device || wake.recipient === device);
    const previous = await this.registration(account, device);
    if (previous) await this.clearRevoked(account, device, previous);
  }

  private async clearRevoked(account: string, device: string, previous?: Registration) {
    previous ??= await this.registration(account, device);
    await this.save(account, device, { ...empty(), activityFence: Math.max(previous?.activityFence ?? 0, this.now()) });
  }

  private dropWakes(account: string, drop: (wake: Wake) => boolean) {
    const queue = this.wakes.get(account);
    if (!queue) return;
    for (const wake of queue) if (drop(wake)) queue.delete(wake);
    if (!queue.size) this.wakes.delete(account);
  }

  private removeWake(account: string, wake: Wake) {
    const queue = this.wakes.get(account);
    if (queue?.delete(wake) && !queue.size) this.wakes.delete(account);
  }

  private registrationChanged(account: string, device: string, previous: Registration, state: Registration) {
    if (previous.provider !== state.provider || previous.notification !== state.notification ||
        previous.webPush?.p256dh !== state.webPush?.p256dh || previous.webPush?.auth !== state.webPush?.auth) {
      this.dropWakes(account, wake => wake.recipient === device);
    }
    const id = `${account}/${device}`;
    const activity = this.activities.get(id);
    if (!activity) return;
    if (!state.activity) {
      this.deleteActivity(id);
      return;
    }
    if (previous.activity?.key !== state.activity.key || previous.provider !== state.provider) {
      for (const [writer, row] of activity.rows) {
        if (row.active) activity.rotating.set(writer, row.at + PUSH_ROW_LEASE_MS);
      }
      activity.rows.clear();
      activity.key = state.activity.key;
      activity.pending = undefined;
      activity.last = undefined;
      if (previous.provider !== state.provider) activity.acceptedStart = false;
    } else if (previous.activity?.token !== state.activity.token && activity.pending?.delivery.event === "start") {
      activity.pending = undefined;
    }
    if (previous.update !== state.update || (state.provider === "fcm" && previous.activity?.token !== state.activity.token)) {
      activity.pending = undefined;
      activity.last = undefined;
    }
  }

  private spend(key: string, limit: number, now: number): boolean {
    let budget = this.budgets.get(key);
    if (!budget || budget.start + WAKE_WINDOW_MS <= now) {
      budget = { start: now, count: 0 };
      this.budgets.set(key, budget);
    }
    if (budget.count >= limit) return false;
    budget.count++;
    return true;
  }

  private async claimWake(account: string, writer: string, kind: string, id: string, now: number): Promise<boolean> {
    if (this.store instanceof PgStore) {
      return (await this.store.db.execute(sql`INSERT INTO push_wake_dedupe VALUES (${account}, ${writer}, ${kind}, ${id}, ${now})
        ON CONFLICT(account, writer, kind, id) DO UPDATE SET at = excluded.at
        WHERE push_wake_dedupe.at <= ${now - WAKE_DEDUPE_MS} RETURNING id`)).length > 0;
    }
    return !!this.store.db.query(`INSERT INTO push_wake_dedupe VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account, writer, kind, id) DO UPDATE SET at = excluded.at
      WHERE push_wake_dedupe.at <= ? RETURNING id`).get(account, writer, kind, id, now, now - WAKE_DEDUPE_MS);
  }

  async prune(): Promise<void> {
    const now = this.now();
    if (now < this.time) return;
    for (const [key, budget] of this.budgets) if (budget.start + WAKE_WINDOW_MS <= now) this.budgets.delete(key);
    for (const [key, at] of this.accountPushCooldown) if (at + WAKE_WINDOW_MS <= now) this.accountPushCooldown.delete(key);
    if (this.store instanceof PgStore) await this.store.db.execute(sql`DELETE FROM push_wake_dedupe WHERE at <= ${now - WAKE_DEDUPE_MS}`);
    else this.store.db.query("DELETE FROM push_wake_dedupe WHERE at <= ?").run(now - WAKE_DEDUPE_MS);
  }

  // All state mutation and dispatch initiation run under the account actor.
  async handle(device: string, { enabled, list }: AccountState, message: Record<string, unknown>) {
    const now = this.now();
    const { account } = list;
    const reject = (code = "invalid") => ({ v: 0, t: "error", code });
    if (!enabled || !list.isActive(device)) return reject("unauthorized");
    const sender = list.requireActive(device);
    if (now < this.time) return reject("stale_push_key");
    this.time = now;
    const spend = (operation: keyof typeof REQUESTS_PER_MINUTE, suffix = "") =>
      this.spend(`${account}/${device}/${operation}/${suffix}`, REQUESTS_PER_MINUTE[operation], now);
    if (message.t === "push_register" || message.t === "push_register_fcm" || message.t === "push_register_web") {
      if (sender.role !== "client") return reject("not_client");
      if (message.t === "push_register_fcm" && !this.fcmEnabled) return reject("unknown_type");
      if (message.t === "push_register_web" && !this.webEnabled) return reject("unknown_type");
      const registration = message.t === "push_register_fcm"
        ? parseFcmRegistration(message)
        : message.t === "push_register_web"
          ? parseWebRegistration(message, this.allowLoopbackWebEndpoint)
          : parseRegistration(message);
      if (!registration || (registration.activity && !verifyActivityKey(list, device, registration.activity, now))) return reject();
      if (!spend("push_register")) return reject("rate_limit");
      const all = await this.registrations(account);
      const previous = all.get(device) ?? empty();
      const proof = registration.activity;
      const exact = registration.provider === previous.provider && registration.notification === previous.notification &&
        registration.update === previous.update &&
        registration.webPush?.p256dh === previous.webPush?.p256dh &&
        registration.webPush?.auth === previous.webPush?.auth &&
        JSON.stringify(registration.activity) === JSON.stringify(previous.activity);
      if (proof && proof.issued <= previous.activityFence && !exact) return reject("stale_push_key");
      const state = {
        ...registration,
        activityFence: proof?.issued ?? Math.max(previous.activityFence, now),
      };
      if (liveRegistration(list, device, state, now) && !liveRegistration(list, device, previous, now) &&
          [...all].filter(([id, value]) => liveRegistration(list, id, value, now)).length >= MAX_REGISTRATIONS) {
        return reject("push_limit");
      }
      if (!await this.save(account, device, state)) return reject("push_token_in_use");
      this.registrationChanged(account, device, previous, state);
      const activityId = `${account}/${device}`;
      const activity = this.activities.get(activityId);
      if (activity) this.deliverActivity(activity, state, list);
      return { v: 0, t: "push_registered", changed: previous.activity?.sig !== proof?.sig };
    }
    if (sender.role !== "machine") return reject("not_machine");
    if (message.t === "push_targets") {
      if (!fields(message, ["v", "t"])) return reject();
      if (!spend("push_targets")) return reject("rate_limit");
      const targets: ActivityTarget[] = [];
      for (const [device, { activity, provider }] of await this.registrations(account)) {
        if (!activity || !this.providerEnabled(provider) || !verifyActivityKey(list, device, activity, now)) continue;
        const { key, issued, expires, sig } = activity;
        targets.push({ device, key, issued, expires, sig });
        if (targets.length === MAX_PUSH_TARGETS) break;
      }
      return { v: 0, t: "push_targets_result", targets };
    }
    if (message.t === "push_notify") {
      const { kind, id } = message;
      if (!fields(message, ["v", "t", "kind", "id"]) || !isPushKind(kind) ||
          typeof id !== "string" || !pushBytes(id, 32)) return reject();
      if (!spend("push_notify", kind) || !this.spend(`${account}/notify`, MAX_WAKES_PER_ACCOUNT, now)) return reject("rate_limit");
      if (!await this.claimWake(account, device, kind, id, now)) return;
      const registrations = await this.registrations(account);
      for (const [recipient, state] of registrations) {
        if (!this.providerEnabled(state.provider) || !activeRole(list, recipient, "client")) continue;
        const delivery = wakeDelivery(state, kind);
        if (!delivery) continue;
        const wake: Wake = {
          writer: device, recipient, delivery,
          retry: retryUntil(now + RETRY_WINDOW_MS), sending: false,
        };
        if (!this.wakes.has(account)) this.wakes.set(account, new Set());
        this.wakes.get(account)!.add(wake);
        this.deliverWake(account, wake, list, state);
      }
      return;
    }
    const { to, key, active, alert, at, sealed } = message;
    if (!fields(message, ["v", "t", "to", "key", "active", "alert", "at", "sealed"]) ||
        !isDeviceId(to) || typeof key !== "string" || !pushBytes(key, 32) ||
        typeof active !== "boolean" || typeof alert !== "boolean" || !isPushTime(at) ||
        Math.abs(now - at) > PUSH_CLOCK_SKEW_MS || typeof sealed !== "string") return reject();
    const bytes = pushBytes(sealed, 125, MAX_ACTIVITY_ROW_BYTES);
    if (!bytes || !ed25519Verify(sender.sign,
      activityRowSigningBytes(activityRowContext(account, to, key), bytes.subarray(0, -64)), bytes.subarray(-64))) return reject();
    if (!spend("push_activity")) return reject("rate_limit");
    const state = await this.registration(account, to);
    if (!state?.activity || !this.providerEnabled(state.provider) || state.activity.key !== key ||
        !verifyActivityKey(list, to, state.activity, now)) return reject("unknown_push_target");
    const id = `${account}/${to}`;
    const activity = this.activities.get(id) ?? {
      account, device: to, key, rows: new Map<string, Row>(),
      acceptedStart: false, rotating: new Map<string, number>(), last: undefined, pending: undefined, sendAfter: 0,
    };
    const current = activity.rows.get(device);
    if ((current && at <= current.at) || (!current && activity.rows.size >= MAX_ROWS)) return;
    activity.rotating.delete(device);
    activity.rows.set(device, { writer: device, active, alert, at, sealed });
    this.setActivity(id, activity);
    this.deliverActivity(activity, state, list);
    return;
  }

  accounts(): string[] {
    return [...new Set([...this.wakes.keys(), ...this.activitiesByAccount.keys()])];
  }

  async sweep({ enabled, list }: AccountState): Promise<void> {
    const now = this.now();
    if (now < this.time) return;
    const { account } = list;
    const registered = enabled ? await this.registrations(account) : undefined;
    for (const wake of this.wakes.get(account) ?? []) {
      this.deliverWake(account, wake, list, registered?.get(wake.recipient));
    }
    for (const id of [...(this.activitiesByAccount.get(account) ?? [])]) {
      const activity = this.activities.get(id);
      if (!activity) continue;
      const state = registered?.get(activity.device);
      if (!state?.activity || !verifyActivityKey(list, activity.device, state.activity, now)) {
        this.deleteActivity(id);
        continue;
      }
      this.deliverActivity(activity, state, list);
      if (!activity.rows.size && !activity.rotating.size && !state.update && !this.activityInFlight.has(id)) this.deleteActivity(id);
    }
  }

  private async send(delivery: PushDelivery): Promise<GatewayResult> {
    this.delivering++;
    try { return await this.gateway(delivery); } catch { return "retry"; }
    finally { this.delivering--; }
  }

  private deliverWake(account: string, wake: Wake, list: DeviceList, state?: Registration) {
    const now = this.now();
    const writerValid = wake.writer === null || activeRole(list, wake.writer, "machine");
    if (!writerValid || !activeRole(list, wake.recipient, "client") ||
        !wakeMatchesState(wake.delivery, state) || now >= wake.retry.expires) {
      this.removeWake(account, wake);
      return;
    }
    if (wake.sending || this.delivering >= MAX_DELIVERING || !readyToSend(wake.retry, now)) return;
    wake.sending = true;
    wake.retry.attempts++;
    // Start network I/O in the actor. Waiting for its result never holds the actor.
    this.track(this.send(wake.delivery).then(result => this.withAccount(account, async ({ enabled, list }) => {
      wake.sending = false;
      if (!this.wakes.get(account)?.has(wake)) return;
      if (enabled && activeRole(list, wake.recipient, "client")) {
        if (result === "invalid_token") {
          const current = await this.registration(account, wake.recipient);
          if (wakeMatchesState(wake.delivery, current)) {
            const next = current!.provider === "fcm" || current!.provider === "web"
              ? { ...empty(), activityFence: current!.activityFence }
              : { ...current!, notification: null };
            await this.save(account, wake.recipient, next);
            this.registrationChanged(account, wake.recipient, current!, next);
          }
        } else if (result === "retry" || typeof result === "object") {
          backOff(wake.retry, result, this.now(), 0, wake.delivery.provider === "fcm" || wake.delivery.provider === "web");
          const writerStillValid = wake.writer === null || activeRole(list, wake.writer, "machine");
          if (writerStillValid && wake.retry.attempts < MAX_ATTEMPTS &&
              wake.retry.next < wake.retry.expires) return;
        }
      }
      this.removeWake(account, wake);
    })));
  }

  private deliverActivity(activity: Activity, state: Registration, list: DeviceList) {
    const now = this.now();
    const { account, device } = activity;
    const id = `${account}/${device}`;
    for (const [writer, row] of activity.rows) {
      if (row.at + PUSH_ROW_LEASE_MS <= now || !activeRole(list, writer, "machine")) activity.rows.delete(writer);
    }
    if (this.activityInFlight.has(id) || !state.activity || state.activity.key !== activity.key ||
        !verifyActivityKey(list, device, state.activity, now)) return;
    for (const [writer, expires] of activity.rotating) {
      if (expires <= now || !activeRole(list, writer, "machine")) activity.rotating.delete(writer);
    }
    const live = [...activity.rows.values()].filter(row => row.active);
    if (state.provider !== "fcm" && !live.length && activity.rotating.size) return;
    if (state.provider === "fcm" ? !activity.rows.size : !state.update && !live.length) {
      activity.acceptedStart = false;
      activity.pending = undefined;
      return;
    }
    if (activity.sendAfter > now || this.delivering >= MAX_DELIVERING) return;
    let delivery: ActivityDelivery;
    if (state.provider === "fcm") {
      const token = state.activity.token;
      const sealed = packRows([...activity.rows.values()], true);
      if (activity.last?.token === token && activity.last.sealed === sealed) return;
      delivery = { provider: "fcm", token, kind: "activity", sealed };
    } else if (state.update) {
      const sealed = packRows(live);
      if (activity.last?.token === state.update && activity.last.sealed === sealed) return;
      // On reconnect a previously registered update token may belong to an active Live Activity.
      delivery = { token: state.update, kind: "activity", event: live.length ? "update" : "end", sealed };
    } else {
      if (activity.acceptedStart) return;
      delivery = { token: state.activity.token, kind: "activity", event: "start", sealed: packRows(live) };
    }
    let pending = activity.pending;
    if (!pending || pending.delivery.event !== delivery.event || pending.delivery.token !== delivery.token ||
        pending.delivery.provider !== delivery.provider ||
        ((delivery.provider === "fcm" || delivery.event === "update") && pending.delivery.sealed !== delivery.sealed &&
          (pending.retry.attempts >= MAX_ATTEMPTS || pending.retry.expires <= now))) {
      const window = delivery.event === "start" ? PUSH_ROW_LEASE_MS : RETRY_WINDOW_MS;
      pending = activity.pending = { delivery, retry: retryUntil(now + window) };
    }
    if (!readyToSend(pending.retry, now)) return;
    pending.delivery = delivery;
    pending.retry.attempts++;
    activity.sendAfter = now + DELIVERY_INTERVAL_MS;
    this.activityInFlight.add(id);
    const attempt = pending;
    this.track(this.send(delivery).then(result => this.withAccount(account, async ({ enabled, list }) => {
      this.activityInFlight.delete(id);
      if (!enabled || !activeRole(list, device, "client") || this.activities.get(id) !== activity) return;
      if (result === "accepted" && delivery.event === "start") {
        // A successful start is associated with this activity, even if the registration rotated
        // while APNs was working. Do not mutate the new registration or its pending request.
        if (activity.rotating.size || [...activity.rows.values()].some(row => row.active)) activity.acceptedStart = true;
        if (activity.pending === attempt) activity.pending = undefined;
        return;
      }
      if (activity.pending !== attempt) return;
      if (result === "retry" || typeof result === "object") {
        // A start with an unknown outcome may already be visible. Give its update
        // token time to arrive. A gateway 429 was rejected before APNs was called.
        backOff(attempt.retry, result, this.now(), delivery.event === "start" ? AMBIGUOUS_START_MS : 0, delivery.provider === "fcm");
        return;
      }
      if (result === "rejected") {
        attempt.retry.attempts = MAX_ATTEMPTS;
        return;
      }
      if (result === "accepted" && (delivery.provider === "fcm" || delivery.event === "update")) {
        activity.last = { token: delivery.token, sealed: delivery.sealed };
      } else {
        const current = await this.registration(account, device);
        if (!current?.activity || current.activity.key !== activity.key || current.provider !== delivery.provider ||
            (delivery.provider === "fcm" || delivery.event === "start" ? current.activity.token : current.update) !== delivery.token) return;
        const next = delivery.provider === "fcm" ? { ...empty(), activityFence: current.activityFence }
          : { ...current, update: null, activity: delivery.event === "start" ? null : current.activity };
        await this.save(account, device, next);
        this.registrationChanged(account, device, current, next);
        if (result === "accepted" && delivery.event === "end") activity.acceptedStart = false;
      }
      activity.pending = undefined;
    })));
  }
}

export function packRows(rows: Row[], terminalFirst = false): string {
  const prioritized = rows.slice().sort((a, b) => (terminalFirst ? Number(a.active) - Number(b.active) : 0) ||
    Number(b.alert) - Number(a.alert) || b.at - a.at ||
    a.writer.localeCompare(b.writer));
  const packed: Uint8Array[] = [];
  const max = ACTIVITY_BUNDLE_BUCKETS.at(-1)!;
  let size = 2;
  for (const row of prioritized) {
    if (packed.length === 8) break;
    const bytes = pushBytes(row.sealed, 125, MAX_ACTIVITY_ROW_BYTES);
    if (!bytes || size + 2 + bytes.length > max) continue;
    packed.push(bytes);
    size += 2 + bytes.length;
  }
  const payload = new Uint8Array(ACTIVITY_BUNDLE_BUCKETS.find(bucket => bucket >= size)!);
  payload[0] = Number(packed.length !== rows.length);
  payload[1] = packed.length;
  const view = new DataView(payload.buffer);
  let offset = 2;
  for (const bytes of packed) {
    view.setUint16(offset, bytes.length);
    payload.set(bytes, offset + 2);
    offset += 2 + bytes.length;
  }
  return b64u(payload);
}

export async function configuredPushGateway(url: string, credentialPath: string): Promise<PushGateway> {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== "/v1/push") throw new Error("Invalid push gateway URL");
  const file = Bun.file(credentialPath);
  const stat = await file.stat();
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Push gateway credential must be a private file");
  const credential = (await file.text()).trim();
  if (!pushBytes(credential, 32)) throw new Error("Invalid push gateway credential");
  return async delivery => {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(delivery),
      signal: AbortSignal.timeout(7_000),
    });
    if (response.body) await response.body.cancel().catch(() => {});
    if (response.status === 204) return "accepted";
    if (response.status === 410) return "invalid_token";
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      return { retryAfterMs: Number.isFinite(retryAfter) ? Math.max(0, retryAfter * 1000) : 0 };
    }
    return response.status >= 500 ? "retry" : "rejected";
  };
}
