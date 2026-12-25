import type { Cluster } from "@bosun/cluster";
import { lua } from "@bosun/cluster";

export interface JoinAnnouncement {
  v: 0; t: "join_announce"; rv: string; device: string; role: "client" | "machine"; expiresAt: number;
}
type Awaitable<T> = T | Promise<T>;
type RoomStatus = (rv: string, expiresAt: number) => Awaitable<unknown>;

/** Requests to join that a client of the account should see when it connects. At most three for each account. */
export interface JoinAnnouncements {
  /** Does nothing if the pairing room is gone or taken. */
  enqueue(account: string, notice: JoinAnnouncement): Awaitable<void>;
  live(account: string): Awaitable<JoinAnnouncement[]>;
  dropByRv(rv: string): Awaitable<void>;
  clear(account: string): Awaitable<void>;
  /** Drops what has ended. Call it from time to time. */
  sweep(): Awaitable<void>;
}

const MAX_PER_ACCOUNT = 3;

/** Without a cluster `status` must answer at once. */
export function localJoinAnnouncements(now: () => number, status: (rv: string, expiresAt: number) => unknown): JoinAnnouncements {
  const pending = new Map<string, JoinAnnouncement[]>();
  const accounts = new Map<string, string>();

  function keep(account: string, wanted: (notice: JoinAnnouncement) => boolean): JoinAnnouncement[] {
    const kept: JoinAnnouncement[] = [];
    for (const notice of pending.get(account) ?? []) {
      if (wanted(notice)) kept.push(notice);
      else accounts.delete(notice.rv);
    }
    if (kept.length) pending.set(account, kept);
    else pending.delete(account);
    return kept;
  }
  const live = (account: string) =>
    keep(account, ({ rv, expiresAt }) => expiresAt > now() && status(rv, expiresAt) === undefined);

  return {
    live,
    enqueue(account, notice) {
      if (status(notice.rv, notice.expiresAt) !== undefined) return;
      const kept = [...live(account).filter(item => item.rv !== notice.rv), notice];
      for (const dropped of kept.splice(0, kept.length - MAX_PER_ACCOUNT)) accounts.delete(dropped.rv);
      pending.set(account, kept);
      accounts.set(notice.rv, account);
    },
    dropByRv(rv) {
      const account = accounts.get(rv);
      if (account !== undefined) keep(account, notice => notice.rv !== rv);
    },
    clear(account) { keep(account, () => false); },
    sweep() { for (const account of [...pending.keys()]) live(account); },
  };
}

// KEYS: order, notices, account of the room. ARGV: room, notice, account, ttl, prefix of the account keys
const enqueueScript = lua(`
local t = redis.call('TIME')
redis.call('ZADD', KEYS[1], t[1] * 1000000 + t[2], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('SET', KEYS[3], ARGV[3], 'PX', ARGV[4])
while redis.call('ZCARD', KEYS[1]) > ${MAX_PER_ACCOUNT} do
  local dropped = redis.call('ZPOPMIN', KEYS[1])[1]
  redis.call('HDEL', KEYS[2], dropped)
  redis.call('DEL', ARGV[5] .. dropped)
end
redis.call('PEXPIRE', KEYS[1], ARGV[4])
redis.call('PEXPIRE', KEYS[2], ARGV[4])
return 1`);

export function sharedJoinAnnouncements({ link }: Cluster, now: () => number, status: RoomStatus): JoinAnnouncements {
  const order = (account: string) => link.key("join", "order", account);
  const notices = (account: string) => link.key("join", "notice", account);
  const room = (rv: string) => link.key("join", "room", rv);
  const drop = async (account: string, rv: string) => {
    await Promise.all([link.call("ZREM", order(account), rv), link.call("HDEL", notices(account), rv), link.call("DEL", room(rv))]);
  };
  return {
    async enqueue(account, notice) {
      const ttl = notice.expiresAt - now();
      if (ttl <= 0 || await status(notice.rv, notice.expiresAt) !== undefined) return;
      await link.script(enqueueScript, [order(account), notices(account), room(notice.rv)],
        [notice.rv, JSON.stringify(notice), account, ttl + 60_000, room("")]);
    },
    async live(account) {
      const rvs = await link.call<string[]>("ZRANGE", order(account), 0, -1);
      if (!rvs.length) return [];
      const kept: JoinAnnouncement[] = [];
      for (const raw of await link.call<(string | null)[]>("HMGET", notices(account), ...rvs)) {
        if (raw === null) continue;
        const notice = JSON.parse(raw) as JoinAnnouncement;
        if (notice.expiresAt > now() && await status(notice.rv, notice.expiresAt) === undefined) kept.push(notice);
        else await drop(account, notice.rv);
      }
      return kept;
    },
    async dropByRv(rv) {
      const account = await link.call<string | null>("GET", room(rv));
      if (account !== null) await drop(account, rv);
    },
    async clear(account) {
      const rvs = await link.call<string[]>("ZRANGE", order(account), 0, -1);
      await link.call("DEL", order(account), notices(account), ...rvs.map(room));
    },
    // Redis expires them.
    sweep() {},
  };
}
