import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  extractRateLimitWait,
  parseRetryAfterMs,
  QUOTA_INITIAL_BACKOFF_MS,
  QUOTA_INTERVAL_MS,
  QUOTA_LONG_BACKOFF_MS,
  QUOTA_MANUAL_REFRESH_COOLDOWN_MS,
  QUOTA_RATE_LIMIT_DEFAULT_MS,
  RuntimeQuotaCadence,
} from "./runtime-quota-cadence.ts";

test("quota admission uses short initial retries (5s -> 15s -> 60s) before escalating to 20/40/60 min and survives restart", () => {
  using db = new Database(":memory:");
  const sec = 1_000;
  const min = 60_000;
  let at = 100 * min;
  let cadence = new RuntimeQuotaCadence(db, at);
  expect(cadence.startProbe("claude", at)).toBe(true);
  expect(cadence.startProbe("claude", at + QUOTA_INTERVAL_MS)).toBe(false);
  expect(cadence.startPublication(at)).toBe(true);

  // Simulated crash while Claude probe was in-flight: failure #1 -> 5s short backoff.
  at += sec;
  cadence = new RuntimeQuotaCadence(db, at);
  expect(cadence.startProbe("claude", at + QUOTA_INITIAL_BACKOFF_MS[0] - 1)).toBe(false);
  expect(cadence.nextDueAt(at)).toBe(at + QUOTA_INITIAL_BACKOFF_MS[0]);
  expect(cadence.startProbe("codex", at)).toBe(true);
  cadence.finishProbe("codex", at, true);
  expect(cadence.canPublish(at + QUOTA_INTERVAL_MS - sec - 1)).toBe(false);
  expect(cadence.canPublish(at + QUOTA_INTERVAL_MS - sec)).toBe(true);

  // Failure #2 -> 15s, Failure #3 -> 60s, Failure #4 -> 20m, Failure #5 -> 40m, Failure #6 -> 60m.
  const ladder = [
    QUOTA_INITIAL_BACKOFF_MS[0],
    QUOTA_INITIAL_BACKOFF_MS[1],
    QUOTA_INITIAL_BACKOFF_MS[2],
    QUOTA_LONG_BACKOFF_MS[0],
    QUOTA_LONG_BACKOFF_MS[1],
    QUOTA_LONG_BACKOFF_MS[2],
  ];
  at += ladder[0]!;
  for (let i = 1; i < ladder.length; i++) {
    expect(cadence.startProbe("claude", at)).toBe(true);
    cadence.finishProbe("claude", at, false);
    const wait = ladder[i]!;
    expect(cadence.startProbe("claude", at + wait - 1)).toBe(false);
    expect(cadence.nextRetryAt("claude", at)).toBe(at + wait);
    at += wait;
  }

  // Recovery resets failure counter back to normal 10m interval.
  expect(cadence.startProbe("claude", at)).toBe(true);
  cadence.finishProbe("claude", at, true);
  expect(cadence.startProbe("claude", at + QUOTA_INTERVAL_MS - 1)).toBe(false);
  expect(cadence.startProbe("claude", at + QUOTA_INTERVAL_MS)).toBe(true);
});

test("HTTP 429 and upstream Retry-After headers are strictly obeyed and cannot be bypassed by manual refresh", () => {
  using db = new Database(":memory:");
  const now = Date.UTC(2026, 11, 1, 10, 0, 0);

  // Delta seconds and HTTP-date parsing.
  expect(parseRetryAfterMs("120", now)).toBe(120_000);
  expect(parseRetryAfterMs(45, now)).toBe(45_000);
  expect(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now)).toBe(90_000);
  expect(extractRateLimitWait({ status: 429, headers: { "Retry-After": "180" } }, now)).toEqual({
    rateLimited: true,
    retryAfterMs: 180_000,
  });
  expect(extractRateLimitWait(new Error("HTTP 429 Too Many Requests; Retry-After: 75"), now)).toEqual({
    rateLimited: true,
    retryAfterMs: 75_000,
  });

  const cadence = new RuntimeQuotaCadence(db, now);
  expect(cadence.startProbe("claude", now)).toBe(true);
  cadence.finishProbe("claude", now, { ok: false, rateLimited: true, retryAfterMs: 180_000 });

  // Neither scheduled nor manual refresh may probe before Retry-After expires.
  expect(cadence.startProbe("claude", now + 179_999)).toBe(false);
  expect(cadence.canManualRefresh("claude", now + 60_000)).toEqual({
    allowed: false,
    reason: "rate_limited",
    retryAt: now + 180_000,
  });
  expect(cadence.startProbe("claude", now + 179_999, { manual: true })).toBe(false);
  expect(cadence.startProbe("claude", now + 180_000, { manual: true })).toBe(true);

  // HTTP 429 without explicit Retry-After still enforces at least QUOTA_RATE_LIMIT_DEFAULT_MS.
  const t2 = now + 180_000;
  cadence.finishProbe("claude", t2, { ok: false, rateLimited: true });
  expect(cadence.startProbe("claude", t2 + QUOTA_RATE_LIMIT_DEFAULT_MS - 1, { manual: true })).toBe(false);
  expect(cadence.startProbe("claude", t2 + QUOTA_RATE_LIMIT_DEFAULT_MS, { manual: true })).toBe(true);
});

test("manual refresh accelerates normal backoff/interval under cooldown and allows immediate publication", () => {
  using db = new Database(":memory:");
  let at = 1_000_000;
  const cadence = new RuntimeQuotaCadence(db, at);
  expect(cadence.startProbe("codex", at)).toBe(true);
  cadence.finishProbe("codex", at, true);
  expect(cadence.startPublication(at)).toBe(true);

  // Normal scheduled probe is blocked for 10m, but manual refresh is allowed immediately once.
  at += 2_000;
  expect(cadence.startProbe("codex", at)).toBe(false);
  expect(cadence.startProbe("codex", at, { manual: true })).toBe(true);
  cadence.finishProbe("codex", at, true);
  expect(cadence.canPublish(at)).toBe(false);
  expect(cadence.canPublish(at, { manual: true })).toBe(true);
  expect(cadence.startPublication(at, { manual: true })).toBe(true);

  // Immediate repeat manual refresh is rate-limited by cooldown (15s).
  expect(cadence.canManualRefresh("codex", at + QUOTA_MANUAL_REFRESH_COOLDOWN_MS - 1)).toEqual({
    allowed: false,
    reason: "cooldown",
    retryAt: at + QUOTA_MANUAL_REFRESH_COOLDOWN_MS,
  });
  expect(cadence.startProbe("codex", at + QUOTA_MANUAL_REFRESH_COOLDOWN_MS - 1, { manual: true })).toBe(false);
  expect(cadence.startProbe("codex", at + QUOTA_MANUAL_REFRESH_COOLDOWN_MS, { manual: true })).toBe(true);
});

test("legacy schema (failures 0..3) migrates cleanly without losing existing schedule rows", () => {
  using db = new Database(":memory:");
  const at = 500_000;
  db.run(`CREATE TABLE bosun_quota_schedule (
    name TEXT PRIMARY KEY CHECK(name IN ('claude', 'codex', 'publication')),
    started INTEGER NOT NULL CHECK(started >= 0),
    next INTEGER NOT NULL CHECK(next >= started),
    failures INTEGER NOT NULL CHECK(failures BETWEEN 0 AND 3),
    inFlight INTEGER NOT NULL CHECK(inFlight IN (0, 1))
  ) STRICT`);
  db.run("INSERT INTO bosun_quota_schedule VALUES ('claude', ?, ?, 2, 0)", [at - 1_000, at + 5_000]);

  const cadence = new RuntimeQuotaCadence(db, at);
  expect(cadence.nextRetryAt("claude", at)).toBe(at + 5_000);
  expect(cadence.startProbe("claude", at + 5_000)).toBe(true);
  cadence.finishProbe("claude", at + 5_000, false); // failures -> 3 (60s)
  expect(cadence.nextRetryAt("claude", at + 5_000)).toBe(at + 5_000 + QUOTA_INITIAL_BACKOFF_MS[2]);
  expect(cadence.startProbe("claude", at + 5_000 + QUOTA_INITIAL_BACKOFF_MS[2])).toBe(true);
  cadence.finishProbe("claude", at + 5_000 + QUOTA_INITIAL_BACKOFF_MS[2], false); // failures -> 4 (20m)
  expect(cadence.nextRetryAt("claude", at + 5_000 + QUOTA_INITIAL_BACKOFF_MS[2])).toBe(
    at + 5_000 + QUOTA_INITIAL_BACKOFF_MS[2] + QUOTA_LONG_BACKOFF_MS[0],
  );
});

test("parseRetryAfterMs rejects signed numeric strings and non-HTTP-date garbage, and past/0 Retry-After falls back to 60s", () => {
  using db = new Database(":memory:");
  const now = Date.UTC(2026, 11, 1, 10, 0, 0);

  expect(parseRetryAfterMs("-5", now)).toBeNull();
  expect(parseRetryAfterMs("+10", now)).toBeNull();
  expect(parseRetryAfterMs("-0", now)).toBeNull();
  expect(parseRetryAfterMs("not a date 2020", now)).toBeNull();
  expect(parseRetryAfterMs("2026-12-01", now)).toBeNull();
  expect(parseRetryAfterMs("120", now)).toBe(120_000);
  expect(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now)).toBe(90_000);

  // Garbage Retry-After on a non-429 error must not produce a false-positive rateLimited flag.
  expect(extractRateLimitWait(new Error("Request failed; Retry-After: -5"), now)).toEqual({
    rateLimited: false,
    retryAfterMs: null,
  });

  // Past HTTP-date parses as 0ms, and finishProbe still enforces at least QUOTA_RATE_LIMIT_DEFAULT_MS (60s).
  const pastDate = new Date(now - 5_000).toUTCString();
  expect(extractRateLimitWait({ status: 429, headers: { "Retry-After": pastDate } }, now)).toEqual({
    rateLimited: true,
    retryAfterMs: 0,
  });
  const cadence = new RuntimeQuotaCadence(db, now);
  expect(cadence.startProbe("codex", now)).toBe(true);
  cadence.finishProbe("codex", now, { ok: false, rateLimited: true, retryAfterMs: 0 });
  expect(cadence.canManualRefresh("codex", now + QUOTA_RATE_LIMIT_DEFAULT_MS - 1)).toEqual({
    allowed: false,
    reason: "rate_limited",
    retryAt: now + QUOTA_RATE_LIMIT_DEFAULT_MS,
  });
  expect(cadence.canManualRefresh("codex", now + QUOTA_RATE_LIMIT_DEFAULT_MS)).toEqual({ allowed: true });
});

test("per-runtime publication cadence isolates Claude and Codex and migrates v2 tables without data loss", () => {
  using db = new Database(":memory:");
  const at = 2_000_000;
  // Simulate pre-per-runtime v2 table (only 'claude', 'codex', 'publication').
  db.run(`CREATE TABLE bosun_quota_schedule (
    name TEXT PRIMARY KEY CHECK(name IN ('claude', 'codex', 'publication')),
    started INTEGER NOT NULL CHECK(started >= 0),
    next INTEGER NOT NULL CHECK(next >= 0),
    failures INTEGER NOT NULL CHECK(failures BETWEEN 0 AND 6),
    inFlight INTEGER NOT NULL CHECK(inFlight IN (0, 1)),
    rateLimitedUntil INTEGER NOT NULL DEFAULT 0 CHECK(rateLimitedUntil >= 0),
    lastManualAt INTEGER NOT NULL DEFAULT 0 CHECK(lastManualAt >= 0)
  ) STRICT`);
  db.run("INSERT INTO bosun_quota_schedule VALUES ('claude', ?, ?, 1, 0, ?, ?)", [at - 1_000, at + 5_000, at + 30_000, at - 500]);

  const cadence = new RuntimeQuotaCadence(db, at);
  // Migrated v2 rateLimitedUntil and lastManualAt counters remain intact.
  expect(cadence.canManualRefresh("claude", at)).toEqual({
    allowed: false,
    reason: "rate_limited",
    retryAt: at + 30_000,
  });

  // Publishing Claude at t=0 does not block Codex from publishing at t+5s.
  expect(cadence.startPublication(at, { runtime: "claude" })).toBe(true);
  expect(cadence.canPublish(at + 5_000, { runtime: "claude" })).toBe(false);
  expect(cadence.canPublish(at + 5_000, { runtime: "codex" })).toBe(true);
  expect(cadence.startPublication(at + 5_000, { runtime: "codex" })).toBe(true);
  expect(cadence.canPublish(at + QUOTA_INTERVAL_MS, { runtime: "claude" })).toBe(true);
  expect(cadence.canPublish(at + QUOTA_INTERVAL_MS, { runtime: "codex" })).toBe(false);
  expect(cadence.canPublish(at + 5_000 + QUOTA_INTERVAL_MS, { runtime: "codex" })).toBe(true);
});
