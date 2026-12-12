import { expect, test } from "bun:test";
import { daemonActivation } from "./activation.ts";
import { startupFailureCode } from "./log-fields.ts";

test("an early commit waits for initialization, coalesces requests and retries failed starts with backoff", async () => {
  const activated = Promise.withResolvers<void>();
  const first = Promise.withResolvers<boolean>();
  const attempts: number[] = [];
  const failures: string[] = [];
  const activation = daemonActivation(async () => {
    attempts.push(performance.now());
    if (attempts.length === 1) return first.promise;
    if (attempts.length === 2) throw new Error("private path or exception text");
    activated.resolve();
    return true;
  }, error => failures.push(startupFailureCode(error)), 20, 100);
  try {
    await activation.identityCommitted();
    expect(attempts).toHaveLength(0);
    const initial = activation.start();
    expect(activation.identityCommitted()).toBe(initial);
    first.reject(Object.assign(new Error("private path"), { code: "EACCES" }));
    await initial;
    await activated.promise;
    await activation.identityCommitted();
    expect(attempts).toHaveLength(3);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(19);
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(39);
    expect(failures).toEqual(["permission_denied", "unknown"]);
  } finally { await activation.stop(); }
});
