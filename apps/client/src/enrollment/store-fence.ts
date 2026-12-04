/** All enrollment-owned bridge calls pass through this fence, including reads
 * held by a data source after its transport closes. */
export function enrollmentStoreFence() {
  let closed = false;
  const pending = new Set<Promise<unknown>>();

  function guard<T extends object>(store: T): T {
    return new Proxy(store, {
      get(target, key) {
        const method = Reflect.get(target, key);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          if (closed) return Promise.reject(new Error("Enrollment is closed"));
          const call = Promise.resolve().then(() => method.apply(target, args));
          pending.add(call);
          const done = () => { pending.delete(call); };
          void call.then(done, done);
          return call;
        };
      },
    });
  }

  return {
    guard,
    async drain() {
      closed = true;
      await Promise.allSettled(pending);
    },
  };
}
