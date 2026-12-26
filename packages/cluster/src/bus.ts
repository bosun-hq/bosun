import type { Redis } from "ioredis";
import { CoordinationError, lua, type RedisLink } from "./link.ts";

/** One registered connection. `gen` grows with every registration in the account and never repeats. */
export interface Entry { instance: string; gen: number; meta: string }
export type AccountView = ReadonlyMap<string, Entry>;
export type BusEvent =
  | { kind: "up"; field: string; entry: Entry; previous?: Entry }
  | { kind: "set"; field: string; entry: Entry }
  | { kind: "down"; field: string; entry: Entry }
  | { kind: "message"; from: string; body: string };

export interface BusHandler {
  /** Runs for every event of a joined account, in the same order on every replica. Must not wait for an account turn. */
  event(account: string, event: BusEvent, view: AccountView): void | Promise<void>;
  /** Events were lost. `view` is the current registry; the owner must bring its own state for the account up to date. */
  resync(account: string, view: AccountView): void | Promise<void>;
}

// The counter starts at the time in microseconds. If Redis loses it, the next value is ahead of every value that a
// replica has seen, which shows up as a gap.
const bump = `
local function bump(key)
  local n = tonumber(redis.call('GET', key) or '0') + 1
  if n == 1 then
    local t = redis.call('TIME')
    n = t[1] * 1000000 + t[2]
  end
  n = string.format('%.0f', n)
  redis.call('SET', key, n, 'EX', 604800)
  return n
end
local function emit(counter, channel, from, kind, field, value, previous)
  local n = bump(counter)
  redis.call('PUBLISH', channel, table.concat({n, from, kind, field, value, previous}, '\\n'))
  return n
end
`;

// KEYS: counter, entries, accounts of the instance. ARGV: channel, instance, ...
const publish = lua(`${bump}
return emit(KEYS[1], ARGV[1], ARGV[2], ARGV[3], '', ARGV[4], '')`);

const claim = lua(`${bump}
local previous = redis.call('HGET', KEYS[2], ARGV[4])
if not previous and redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[6]) then return {'0', ''} end
if redis.call('EXISTS', KEYS[1]) == 0 then bump(KEYS[1]) end
local gen = string.format('%.0f', tonumber(redis.call('GET', KEYS[1])) + 1)
local value = ARGV[2] .. '|' .. gen .. '|' .. ARGV[5]
redis.call('HSET', KEYS[2], ARGV[4], value)
redis.call('SADD', KEYS[3], ARGV[3])
emit(KEYS[1], ARGV[1], ARGV[2], 'up', ARGV[4], value, previous or '')
return {gen, previous or ''}`);

const update = lua(`${bump}
local prefix = ARGV[2] .. '|' .. ARGV[4] .. '|'
local current = redis.call('HGET', KEYS[2], ARGV[3])
if not current or string.sub(current, 1, #prefix) ~= prefix then return '0' end
if ARGV[5] == '' then
  redis.call('HDEL', KEYS[2], ARGV[3])
  return emit(KEYS[1], ARGV[1], ARGV[2], 'down', ARGV[3], current, '')
end
local value = prefix .. ARGV[5]
redis.call('HSET', KEYS[2], ARGV[3], value)
return emit(KEYS[1], ARGV[1], ARGV[2], 'set', ARGV[3], value, '')`);

// Puts back an entry that Redis lost. An entry with a later generation always wins.
const restore = lua(`${bump}
local value = ARGV[2] .. '|' .. ARGV[5] .. '|' .. ARGV[6]
local current = redis.call('HGET', KEYS[2], ARGV[4])
if current == value then return '1' end
if current then
  local gen = string.match(current, '^[^|]*|(%d+)|')
  if tonumber(gen) >= tonumber(ARGV[5]) then return '0' end
end
redis.call('HSET', KEYS[2], ARGV[4], value)
redis.call('SADD', KEYS[3], ARGV[3])
local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n < tonumber(ARGV[5]) then redis.call('SET', KEYS[1], ARGV[5], 'EX', 604800) end
return emit(KEYS[1], ARGV[1], ARGV[2], 'up', ARGV[4], value, current or '')`);

// Creates the counter, so that the first event of an account is not mistaken for a gap.
const snapshot = lua(`${bump}
return {redis.call('GET', KEYS[1]) or bump(KEYS[1]), redis.call('HGETALL', KEYS[2])}`);

// Removes an entry whose claim had no answer. The metadata holds the connection's own ID, so it cannot match another one.
const abandon = lua(`${bump}
local current = redis.call('HGET', KEYS[2], ARGV[3])
if not current or string.sub(current, 1, #ARGV[2] + 1) ~= ARGV[2] .. '|' then return '0' end
if string.match(current, '^[^|]*|%d+|(.*)$') ~= ARGV[4] then return '0' end
redis.call('HDEL', KEYS[2], ARGV[3])
return emit(KEYS[1], ARGV[1], ARGV[2], 'down', ARGV[3], current, '')`);

// Removes what a dead instance left behind in one account. Expiry is checked in the same step as the removal.
const reap = lua(`${bump}
local t = redis.call('TIME')
local expires = redis.call('ZSCORE', KEYS[3], ARGV[2])
if expires and tonumber(expires) > t[1] * 1000 + math.floor(t[2] / 1000) then return 0 end
local prefix = ARGV[2] .. '|'
local rows = redis.call('HGETALL', KEYS[2])
for i = 1, #rows, 2 do
  if string.sub(rows[i + 1], 1, #prefix) == prefix then
    redis.call('HDEL', KEYS[2], rows[i])
    emit(KEYS[1], ARGV[1], ARGV[2], 'down', rows[i], rows[i + 1], '')
  end
end
if ARGV[3] == '1' then emit(KEYS[1], ARGV[1], ARGV[2], 'resync', '', '', '') end
return 1`);

interface Joined {
  account: string;
  references: number;
  /** Last event whose handler has finished. Undefined until the first snapshot. */
  applied: number | undefined;
  /** Last event accepted for handling. */
  received: number;
  view: Map<string, Entry>;
  buffered: Message[];
  chain: Promise<void> | undefined;
  loading: Promise<void> | undefined;
  waiters: { n: number; wake: () => void }[];
}
interface Message { n: number; from: string; kind: string; field: string; value: string; previous: string }

function parseEntry(value: string): Entry {
  const first = value.indexOf("|"), second = value.indexOf("|", first + 1);
  return { instance: value.slice(0, first), gen: Number(value.slice(first + 1, second)), meta: value.slice(second + 1) };
}

function parseView(rows: string[]): Map<string, Entry> {
  const view = new Map<string, Entry>();
  for (let i = 0; i < rows.length; i += 2) view.set(rows[i]!, parseEntry(rows[i + 1]!));
  return view;
}

const BARRIER_TIMEOUT_MS = 4000;
const MAX_BUFFERED = 4096;

/**
 * An ordered event feed and connection registry for each account.
 *
 * Redis Pub/Sub can lose messages, so each one carries the next value of a per-account counter that Redis increments in
 * the same step as the publish. A replica that sees a gap, or finds the counter ahead after it reconnects, calls
 * `resync`: the owner then goes back to PostgreSQL. A lost message therefore costs a resync and is never silent.
 */
export class AccountBus {
  private readonly accounts = new Map<string, Joined>();
  private readonly undelivered = new Set<string>();
  private readonly unreleased = new Set<() => Promise<unknown>>();
  private readonly channelPrefix: string;

  constructor(private readonly link: RedisLink, private readonly subscriber: Redis, readonly instance: string,
    private readonly handler: BusHandler) {
    this.channelPrefix = link.key("a", "");
  }

  private channel(account: string) { return this.channelPrefix + account; }
  private keys(account: string) {
    return [this.link.key("n", account), this.link.key("e", account), this.link.key("i", this.instance, "a")];
  }

  /** Starts to follow an account. Resolves when `view` is complete and later events will reach the handler. */
  async join(account: string): Promise<void> {
    let state = this.accounts.get(account);
    if (!state) {
      state = { account, references: 0, applied: undefined, received: 0, view: new Map(), buffered: [], chain: undefined,
        loading: undefined, waiters: [] };
      this.accounts.set(account, state);
      const joining = state;
      state.loading = (async () => {
        try { await this.subscriber.subscribe(this.channel(account)); }
        catch (error) { throw new CoordinationError(undefined, { cause: error }); }
        await this.load(joining, false);
      })().finally(() => { joining.loading = undefined; });
    }
    state.references++;
    try { await state.loading; }
    catch (error) { this.leave(account); throw error; }
  }

  leave(account: string): void {
    const state = this.accounts.get(account);
    if (!state || --state.references > 0) return;
    this.accounts.delete(account);
    for (const waiter of state.waiters) waiter.wake();
    void this.subscriber.unsubscribe(this.channel(account)).catch(() => {});
  }

  /** The registry as of the last handled event, for a joined account. */
  view(account: string): AccountView | undefined {
    const state = this.accounts.get(account);
    return state?.applied === undefined ? undefined : state.view;
  }

  /** The current registry, read from Redis. For accounts that this replica does not follow. */
  async read(account: string): Promise<AccountView> {
    return parseView((await this.link.script<[string, string[]]>(snapshot, this.keys(account).slice(0, 2)))[1]);
  }

  /**
   * Sends an event to every replica that follows the account. Never throws: a message that may not have arrived turns
   * into a resync as soon as Redis answers again.
   */
  publish(account: string, body: string): Promise<void> {
    return this.link.script(publish, this.keys(account).slice(0, 1), [this.channel(account), this.instance, "m", body])
      .then(() => {}, () => { this.undelivered.add(account); });
  }

  /**
   * Registers a connection, replacing one with the same field. Undefined when the account has `limit` others.
   * `meta` must hold an ID that is unique to the connection.
   */
  async claim(account: string, field: string, meta: string, limit = Number.MAX_SAFE_INTEGER): Promise<{ gen: number; previous?: Entry } | undefined> {
    let gen, previous;
    try {
      [gen, previous] = await this.link.script<[string, string]>(claim, this.keys(account),
        [this.channel(account), this.instance, account, field, meta, limit]);
    } catch (error) {
      this.unreleased.add(() => this.link.script(abandon, this.keys(account).slice(0, 2),
        [this.channel(account), this.instance, field, meta]));
      throw error;
    }
    if (gen === "0") return;
    await this.barrier(account, Number(gen));
    return { gen: Number(gen), ...(previous && { previous: parseEntry(previous) }) };
  }

  /** Changes the metadata of a connection that is still registered with this generation. */
  async update(account: string, field: string, gen: number, meta: string): Promise<boolean> {
    return this.change(account, field, gen, meta);
  }

  /** Removes a connection. Does nothing if another one has replaced it. Retried later if Redis does not answer. */
  async release(account: string, field: string, gen: number): Promise<void> {
    const keys = this.keys(account).slice(0, 2);
    const remove = () => this.link.script(update, keys, [this.channel(account), this.instance, field, gen, ""]);
    try { await remove(); } catch { this.unreleased.add(remove); }
  }

  private async change(account: string, field: string, gen: number, meta: string): Promise<boolean> {
    const n = Number(await this.link.script<string>(update, this.keys(account).slice(0, 2),
      [this.channel(account), this.instance, field, gen, meta]));
    if (n) await this.barrier(account, n);
    return n > 0;
  }

  /** Registers a connection again after Redis lost data. False if a later one owns the field. */
  async restore(account: string, field: string, gen: number, meta: string): Promise<boolean> {
    const n = await this.link.script<string>(restore, this.keys(account), [this.channel(account), this.instance, account, field, gen, meta]);
    return n !== "0";
  }

  /** Resolves when this replica has handled event `n` of a joined account. */
  async barrier(account: string, n: number): Promise<void> {
    const state = this.accounts.get(account);
    if (!state) return;
    if (state.loading) await state.loading;
    if (n === 0 && state.applied !== undefined && state.applied > 0) {
      // Redis no longer has the counter, so events between `applied` and the loss are unknown.
      await this.reload(state);
      return;
    }
    if (state.applied !== undefined && state.applied >= n) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.waiters = state.waiters.filter(entry => entry !== waiter);
        void this.reload(state).catch(() => {});
        reject(new CoordinationError("account events are late"));
      }, BARRIER_TIMEOUT_MS);
      const waiter = { n, wake: () => { clearTimeout(timer); resolve(); } };
      state.waiters.push(waiter);
    });
  }

  // ---- called by the cluster ----

  /** Ends every retry loop, so that a stopped replica can exit. */
  close(): void {
    for (const state of this.accounts.values()) for (const waiter of state.waiters) waiter.wake();
    this.accounts.clear();
  }

  receive(channel: string, raw: string): boolean {
    if (!channel.startsWith(this.channelPrefix)) return false;
    const state = this.accounts.get(channel.slice(this.channelPrefix.length));
    if (!state) return true;
    const [n, from, kind, field, value, previous] = raw.split("\n") as [string, string, string, string, string, string];
    this.accept(state, { n: Number(n), from, kind, field, value, previous });
    return true;
  }

  private accept(state: Joined, message: Message) {
    if (state.applied === undefined) {
      state.buffered.push(message);
      if (state.buffered.length > MAX_BUFFERED) state.buffered.shift(); // Shows up as a gap.
      return;
    }
    if (message.n <= state.received) return;
    if (message.n !== state.received + 1 || message.kind === "resync") {
      state.buffered.push(message);
      void this.reload(state).catch(() => {});
      return;
    }
    state.received = message.n;
    if (state.chain) {
      state.chain = state.chain.then(() => this.handle(state, message));
      this.settle(state, state.chain);
      return;
    }
    const work = this.handle(state, message);
    if (work) this.settle(state, state.chain = work);
  }

  private settle(state: Joined, chain: Promise<void>) {
    void chain.then(() => { if (state.chain === chain) state.chain = undefined; });
  }

  private handle(state: Joined, message: Message): void | Promise<void> {
    if (this.accounts.get(state.account) !== state || state.applied === undefined || message.n <= state.applied) return;
    let event: BusEvent;
    const { kind, field } = message;
    if (kind === "m") event = { kind: "message", from: message.from, body: message.value };
    else {
      const entry = parseEntry(message.value);
      if (kind === "down") state.view.delete(field);
      else state.view.set(field, entry);
      event = kind === "up"
        ? { kind, field, entry, ...(message.previous && { previous: parseEntry(message.previous) }) }
        : { kind: kind as "set" | "down", field, entry };
    }
    const done = () => {
      if (state.applied === undefined || message.n <= state.applied) return;
      state.applied = message.n;
      if (!state.waiters.length) return;
      const ready = state.waiters.filter(waiter => waiter.n <= message.n);
      state.waiters = state.waiters.filter(waiter => waiter.n > message.n);
      for (const waiter of ready) waiter.wake();
    };
    const failed = () => { void this.reload(state).catch(() => {}); };
    try {
      const work = this.handler.event(state.account, event, state.view);
      if (work) return work.then(done, failed);
      done();
    } catch { failed(); }
  }

  /** Takes a new snapshot, tells the owner to resync, and then continues with the events after the snapshot. */
  private reload(state: Joined): Promise<void> {
    return state.loading ??= (async () => {
      state.applied = undefined;
      try {
        for (let delay = 50; this.accounts.get(state.account) === state; delay = Math.min(delay * 2, 1000)) {
          try { return await this.load(state, true); }
          catch { await Bun.sleep(delay); }
        }
      } finally { state.loading = undefined; }
    })();
  }

  private async load(state: Joined, resync: boolean) {
    const [counter, rows] = await this.link.script<[string, string[]]>(snapshot, this.keys(state.account).slice(0, 2));
    if (this.accounts.get(state.account) !== state) return;
    state.view = parseView(rows);
    const n = Number(counter);
    if (resync) await this.handler.resync(state.account, state.view);
    if (this.accounts.get(state.account) !== state) return;
    state.applied = state.received = n;
    const { buffered } = state;
    state.buffered = [];
    const ready = state.waiters.filter(waiter => waiter.n <= n);
    state.waiters = state.waiters.filter(waiter => waiter.n > n);
    for (const waiter of ready) waiter.wake();
    // A resync marker at or before the snapshot is satisfied by it.
    for (const message of buffered) this.accept(state, message);
  }

  /** After the subscriber connection came back: subscribe again and find out what was missed. */
  async reconnected(): Promise<void> {
    const states = [...this.accounts.values()];
    for (let at = 0; at < states.length; at += 256) {
      await this.subscriber.subscribe(...states.slice(at, at + 256).map(state => this.channel(state.account)));
    }
    for (const state of states) void this.verify(state).catch(() => {});
  }

  private async verify(state: Joined) {
    if (state.loading) { await state.loading; return; }
    // Events that Redis has published can still be on their way, and later ones can arrive before the reply.
    // Only a difference that remains proves a loss.
    for (let attempt = 0; attempt < 3; attempt++) {
      let counter: string;
      try { [counter] = await this.link.script<[string, string[]]>(snapshot, this.keys(state.account).slice(0, 2)); }
      catch {
        // The command connection can come back after the subscriber. Without an answer a loss would stay unnoticed.
        if (state.loading || this.accounts.get(state.account) !== state) return;
        await Bun.sleep(100);
        attempt--;
        continue;
      }
      if (state.loading || this.accounts.get(state.account) !== state || Number(counter) === state.received) return;
      await Bun.sleep(50);
      if (Number(counter) === state.received) return;
    }
    if (!state.loading && this.accounts.get(state.account) === state) await this.reload(state);
  }

  /** Checks every followed account against Redis, for example after this instance was declared dead. */
  async reloadAll(): Promise<void> {
    await Promise.allSettled([...this.accounts.values()].map(state => this.reload(state)));
  }

  /** Repeats releases that had no answer, and turns publishes whose outcome is unknown into resyncs. */
  async flush(): Promise<void> {
    for (const work of [...this.unreleased]) {
      await work();
      this.unreleased.delete(work);
    }
    for (const account of [...this.undelivered]) await this.requestResync(account);
  }

  markUndelivered(account: string) { this.undelivered.add(account); }

  async requestResync(account: string): Promise<void> {
    this.undelivered.add(account);
    await this.link.script(publish, this.keys(account).slice(0, 1), [this.channel(account), this.instance, "resync", ""]);
    this.undelivered.delete(account);
  }

  async reap(instance: string, account: string, interrupted: boolean, instances: string): Promise<void> {
    const [counter, entries] = this.keys(account) as [string, string];
    await this.link.script(reap, [counter, entries, instances], [this.channel(account), instance, interrupted ? 1 : 0]);
  }
}
