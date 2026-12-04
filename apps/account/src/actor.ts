// ActorHost (plan §7.8): one logical actor per key, with calls on the same key run strictly in order.
// This in-process implementation is enough for a single-replica relay; a Durable Objects adapter can
// implement the same interface later.
export interface ActorHost {
  /** Runs `fn` after every earlier call for the same key has settled. */
  run<T>(key: string, fn: () => T | Promise<T>): Promise<T>;
}

export class InProcessActorHost implements ActorHost {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}
