import { CoordinationError, lua, type Cluster } from "@bosun/cluster";
import type { PushDelivery } from "@bosun/identity";

export type Row = { writer: string; active: boolean; alert: boolean; at: number; sealed: string };
export type ActivityDelivery = Extract<PushDelivery, { kind: "activity" }>;
export type WakeDelivery = Exclude<PushDelivery, ActivityDelivery>;
export type Retry = { attempts: number; expires: number; next: number };
export type Wake = {
  id: string;
  /** Machine device ID for machine-originated notices; null for account-service notices (e.g. device_join). */
  writer: string | null;
  recipient: string;
  delivery: WakeDelivery;
  retry: Retry;
  /** Set while an attempt has no result yet: when to stop waiting for the replica that sent it. */
  sendingUntil?: number;
};
export type Activity = {
  id: string;
  key: string;
  rows: Map<string, Row>;
  acceptedStart: boolean;
  rotating: Map<string, number>;
  last?: { token: string; sealed: string } | undefined;
  pending?: { id: string; delivery: ActivityDelivery; retry: Retry } | undefined;
  sendAfter: number;
};

/** What the push service remembers about one account between turns. */
export interface PushState {
  wakes: Map<string, Wake>;
  /** By recipient device. */
  activities: Map<string, Activity>;
  /** Activity updates without a result, by recipient device. They outlive a removed activity. */
  inFlight: Map<string, { attempt: string; until: number }>;
  budgets: Map<string, { start: number; count: number }>;
  cooldowns: Map<string, number>;
  /** Version in the shared store. */
  version: number;
}

export interface PushStates {
  /** How long to wait for the result of an attempt before another replica may take over. */
  readonly attemptMs: number;
  /** Must run in the account's turn, as must `save`. */
  load(account: string): Promise<PushState>;
  save(account: string, state: PushState, now: number): Promise<void>;
  /** Accounts with work for a sweep. A shared store gives each account to one replica. */
  due(now: number): Promise<string[]>;
  /** Forgets counters that no longer limit anything. */
  prune(now: number): void;
}

export const PUSH_COUNTER_MS = 60_000;

const create = (): PushState => ({
  wakes: new Map(), activities: new Map(), inFlight: new Map(), budgets: new Map(), cooldowns: new Map(), version: 0,
});
const hasWork = (state: PushState) => state.wakes.size > 0 || state.activities.size > 0;

function pruneCounters(state: PushState, now: number) {
  for (const [key, budget] of state.budgets) if (budget.start + PUSH_COUNTER_MS <= now) state.budgets.delete(key);
  for (const [key, at] of state.cooldowns) if (at + PUSH_COUNTER_MS <= now) state.cooldowns.delete(key);
}

export class LocalPushStates implements PushStates {
  readonly attemptMs = Number.POSITIVE_INFINITY;
  private readonly states = new Map<string, PushState>();

  async load(account: string) {
    let state = this.states.get(account);
    if (!state) this.states.set(account, state = create());
    return state;
  }

  async save() { /* `load` returned the live object. */ }

  async due() { return [...this.states].flatMap(([account, state]) => hasWork(state) ? [account] : []); }

  prune(now: number) {
    for (const [account, state] of this.states) {
      pruneCounters(state, now);
      if (!hasWork(state) && !state.inFlight.size && !state.budgets.size && !state.cooldowns.size) this.states.delete(account);
    }
  }
}

// KEYS: state, due index. ARGV: expected version, state, account, due time or "", lifetime.
const store = lua(`
local current = redis.call('GET', KEYS[1])
local version = current and string.match(current, '^(%d+)|') or '0'
if version ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], (tonumber(ARGV[1]) + 1) .. '|' .. ARGV[2], 'PX', ARGV[5])
if ARGV[4] == '' then redis.call('ZREM', KEYS[2], ARGV[3])
else redis.call('ZADD', KEYS[2], ARGV[4], ARGV[3]) end
return 1`);
// Moves what it returns into the future. If the replica dies before it saves the state, others see the account again.
const claimDue = lua(`
local accounts = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 256)
for _, account in ipairs(accounts) do redis.call('ZADD', KEYS[1], ARGV[2], account) end
return accounts`);

const SWEEP_MS = 5000;
const SWEEP_CLAIM_MS = 15_000;
const STATE_TTL_MS = 86_400_000;

/**
 * Keeps the state in Redis, so that a machine or phone can move between replicas and a pending retry survives the
 * replica that made the first attempt.
 *
 * If Redis loses its data, pending wakes are gone and are not repeated: push_wake_dedupe in PostgreSQL still holds
 * their claims. A wake only tells a phone to look, and what it announces is in PostgreSQL, so a missing notice is
 * better than a repeated one. Activity rows come back with the next refresh of each machine.
 */
export class SharedPushStates implements PushStates {
  readonly attemptMs = 60_000;

  constructor(private readonly cluster: Cluster) {}

  private keys(account: string) { return [this.cluster.link.key("push", account), this.cluster.link.key("push-due")]; }

  async load(account: string): Promise<PushState> {
    const raw = await this.cluster.link.call<string | null>("GET", this.keys(account)[0]!);
    if (raw === null) return create();
    const split = raw.indexOf("|");
    const { wakes, activities, inFlight, budgets, cooldowns } = JSON.parse(raw.slice(split + 1));
    return {
      wakes: new Map(wakes),
      activities: new Map(activities.map(([device, { rows, rotating, ...activity }]: [string, { rows: []; rotating: [] }]) =>
        [device, { ...activity, rows: new Map(rows), rotating: new Map(rotating) }])),
      inFlight: new Map(inFlight), budgets: new Map(budgets), cooldowns: new Map(cooldowns),
      version: Number(raw.slice(0, split)),
    };
  }

  async save(account: string, state: PushState, now: number): Promise<void> {
    pruneCounters(state, now);
    for (const [device, { until }] of state.inFlight) if (until <= now && !state.activities.has(device)) state.inFlight.delete(device);
    const text = JSON.stringify({
      wakes: [...state.wakes],
      activities: [...state.activities].map(([device, activity]) =>
        [device, { ...activity, rows: [...activity.rows], rotating: [...activity.rotating] }]),
      inFlight: [...state.inFlight], budgets: [...state.budgets], cooldowns: [...state.cooldowns],
    });
    const stored = await this.cluster.link.script<number>(store, this.keys(account),
      [state.version, text, account, hasWork(state) ? now + SWEEP_MS : "", STATE_TTL_MS]);
    // The turn lost its lease, and another replica has changed the state since `load`.
    if (!stored) throw new CoordinationError("push state changed");
    state.version++;
  }

  due(now: number) {
    return this.cluster.link.script<string[]>(claimDue, [this.keys("")[1]!], [now, now + SWEEP_CLAIM_MS]);
  }

  prune() { /* `save` prunes, and unused states expire. */ }
}
