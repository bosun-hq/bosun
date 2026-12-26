interface Limit {
  perSecond: number;
  burst: number;
}

interface Bucket {
  remaining: number;
  at: number;
}

function allowance(limit: Limit, bucket: Bucket | undefined, at: number): number {
  if (!bucket) return limit.burst;
  return Math.min(limit.burst, bucket.remaining + (at - bucket.at) * limit.perSecond / 1000);
}

/** Application messages share a process ceiling and spend from their own account or development bucket. */
export class MessageBudget {
  private readonly accounts = new Map<string, Bucket>();
  private readonly accountBytes = new Map<string, Bucket>();
  private development: Bucket | undefined;
  private global: Bucket | undefined;

  constructor(
    private readonly relayLimit: Limit,
    private readonly accountLimit: Limit,
    private readonly maxAccounts = 4096,
    private readonly byteLimit?: Limit,
  ) {}

  take(account: string | undefined, at: number, bytes = 0): boolean {
    const global = allowance(this.relayLimit, this.global, at);
    if (global < 1) return false;

    const previous = account === undefined ? this.development : this.accounts.get(account);
    const remaining = allowance(this.accountLimit, previous, at);
    if (remaining < 1) return false;
    if (account !== undefined && !previous && this.accounts.size >= this.maxAccounts) return false;
    if (this.byteLimit && account !== undefined) {
      const remainingBytes = allowance(this.byteLimit, this.accountBytes.get(account), at);
      if (remainingBytes < bytes) return false;
      this.accountBytes.set(account, { remaining: remainingBytes - bytes, at });
    }

    const bucket = { remaining: remaining - 1, at };
    if (account === undefined) this.development = bucket;
    else this.accounts.set(account, bucket);
    this.global = { remaining: global - 1, at };
    return true;
  }

  /** Takes what another process admitted for an account that this one is limiting. */
  charge(account: string, at: number, messages: number, bytes: number): void {
    const bucket = this.accounts.get(account);
    if (!bucket) return;
    this.accounts.set(account, { remaining: Math.max(-this.accountLimit.burst, allowance(this.accountLimit, bucket, at) - messages), at });
    if (!this.byteLimit) return;
    const left = allowance(this.byteLimit, this.accountBytes.get(account), at) - bytes;
    this.accountBytes.set(account, { remaining: Math.max(-this.byteLimit.burst, left), at });
  }

  prune(at: number): void {
    for (const [account, bucket] of this.accounts) {
      if (allowance(this.accountLimit, bucket, at) !== this.accountLimit.burst) continue;
      if (this.byteLimit && allowance(this.byteLimit, this.accountBytes.get(account), at) !== this.byteLimit.burst) continue;
      this.accounts.delete(account);
      this.accountBytes.delete(account);
    }
  }
}
