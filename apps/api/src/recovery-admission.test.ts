import { expect, test } from "bun:test";
import { MAX_RECOVERY_BODY, readRecoveryAbortBody, readRecoveryBody, RecoveryRateLimits } from "./recovery-admission.ts";

test("recovery admission has independent sliding windows for operations, accounts and ingress IPs", () => {
  const start = 1_800_000_000_000;
  let now = start;
  const limits = new RecoveryRateLimits(() => now);
  for (let index = 0; index < 6; index++) {
    expect(limits.take("rotate", "account", "fixture-account")).toBeUndefined();
    now++;
  }
  expect(limits.take("rotate", "account", "fixture-account")).toBe(start + 60_000);
  // Abort uses an independent rate window so an exhausted commit budget never throttles abort.
  for (let index = 0; index < 12; index++) {
    expect(limits.take("abort", "account", "fixture-account")).toBeUndefined();
  }
  expect(limits.take("abort", "account", "fixture-account")).toBe(start + 60_006);
  expect(limits.take("rotate", "account", "another-fixture")).toBeUndefined();
  expect(limits.take("request", "account", "fixture-account")).toBeUndefined();
  for (let index = 0; index < 24; index++) {
    expect(limits.take("rotate", "ip", "127.0.0.1")).toBeUndefined();
  }
  expect(limits.take("rotate", "ip", "127.0.0.1")).toBe(start + 60_006);
  expect(limits.take("abort", "ip", "127.0.0.1")).toBeUndefined();
  now = start + 60_000;
  expect(limits.take("rotate", "account", "fixture-account")).toBeUndefined();
  expect(limits.take("rotate", "account", "fixture-account")).toBe(start + 60_001);
  expect(limits.take("rotate", "ip", "127.0.0.1")).toBe(start + 60_006);
  now = start + 60_006;
  expect(limits.take("rotate", "ip", "127.0.0.1")).toBeUndefined();
  expect(limits.take("abort", "account", "fixture-account")).toBeUndefined();
});

test("recovery POST bounds the body before JSON and caps the support list", async () => {
  const read = (body: string) => readRecoveryBody(new Request("http://127.0.0.1/v0/recovery/rotate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }));
  const oversized = await read(" ".repeat(MAX_RECOVERY_BODY + 1));
  expect(oversized).toBeInstanceOf(Response);
  expect((oversized as Response).status).toBe(413);
  expect(await (oversized as Response).json()).toEqual({ code: "too_large" });
  const support = await read(JSON.stringify({ entry: {}, support: Array.from({ length: 65 }, () => null) }));
  expect((support as Response).status).toBe(400);
  expect(await (support as Response).json()).toEqual({ code: "support_limit" });
  expect(await read(" { \"support\" : [], \"entry\" : {} } ")).toEqual({ entry: {}, support: [] });

  const readAbort = (body: string) => readRecoveryAbortBody(new Request("http://127.0.0.1/v0/recovery/rotate/abort", {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }));
  const oversizedAbort = await readAbort(" ".repeat(MAX_RECOVERY_BODY + 1));
  expect(oversizedAbort).toBeInstanceOf(Response);
  expect((oversizedAbort as Response).status).toBe(413);
  expect(await (oversizedAbort as Response).json()).toEqual({ code: "too_large" });
  const badShape = await readAbort(JSON.stringify({ entry: {}, sig: "abc", extra: 1 }));
  expect(badShape).toBeInstanceOf(Response);
  expect((badShape as Response).status).toBe(400);
  expect(await (badShape as Response).json()).toEqual({ code: "invalid" });
  expect(await readAbort('{"entry":{},"sig":"abc"}')).toEqual({ entry: {}, sig: "abc" });
});
