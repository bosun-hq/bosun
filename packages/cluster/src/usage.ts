import { lua, type RedisLink } from "./link.ts";

const report = lua(`
local a = redis.call('HINCRBY', KEYS[1], 'messages', ARGV[1])
local b = redis.call('HINCRBY', KEYS[1], 'bytes', ARGV[2])
redis.call('PEXPIRE', KEYS[1], 10000)
return {a, b}`);

interface Usage { messages: number; bytes: number; seen?: [number, number] }

/**
 * Tells each replica what the others admitted for the accounts that both serve, so that a local rate limit stays close
 * to one limit for all. Totals travel at every `exchange`, so a burst can exceed the limit until the next one.
 */
export class SharedUsage {
  private readonly accounts = new Map<string, Usage>();
  private running = false;

  constructor(private readonly link: RedisLink, private readonly charge: (account: string, messages: number, bytes: number) => void) {}

  add(account: string, bytes: number) {
    const usage = this.accounts.get(account) ?? { messages: 0, bytes: 0 };
    usage.messages++;
    usage.bytes += bytes;
    this.accounts.set(account, usage);
  }

  async exchange(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all([...this.accounts].map(async ([account, usage]) => {
        const { messages, bytes, seen } = usage;
        usage.messages = usage.bytes = 0;
        if (!messages) { this.accounts.delete(account); return; }
        const total = await this.link.script<[number, number]>(report, [this.link.key("u", account)], [messages, bytes]);
        usage.seen = total;
        // Without an earlier total, or after Redis dropped it, there is nothing to compare with.
        if (!seen || total[0] < seen[0] + messages) return;
        this.charge(account, total[0] - seen[0] - messages, total[1] - seen[1] - bytes);
      }));
    } catch { /* The local limit still applies. */ } finally { this.running = false; }
  }
}
