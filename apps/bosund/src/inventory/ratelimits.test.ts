import { expect, test } from "bun:test";
import { RateLimitBook, codexProbeObservations, codexRateLimitObservations, mapWindow } from "./ratelimits.ts";

const T0 = Date.parse("2026-11-25T01:00:00Z");
const HOUR = 3_600_000;

test("window mapping proposed in #116", () => {
  expect(mapWindow("claude", "five_hour")).toBe("five_hour");
  expect(mapWindow("claude", "seven_day")).toBe("weekly");
  expect(mapWindow("claude", "seven_day_opus")).toBe("weekly");
  expect(mapWindow("claude", "overage")).toBe("unknown");
  expect(mapWindow("claude", null)).toBe("unknown");
  expect(mapWindow("codex", "codex:primary")).toBe("primary");
  expect(mapWindow("codex", "secondary")).toBe("secondary");
  // A known window length wins over the slot name.
  expect(mapWindow("codex", "codex:primary", 10_080)).toBe("weekly");
  expect(mapWindow("codex", "codex:primary", 300)).toBe("five_hour");
  expect(mapWindow("dsh", "anything")).toBe("unknown");
});

test("adapter events: newest per (account, window) wins, older ones are ignored", () => {
  const book = new RateLimitBook();
  book.observeQuota("acct_a", { runtime: "claude", status: "allowed", window: "five_hour", utilization: 0.4, resetsAt: T0 + 2 * HOUR, at: T0 });
  book.observeQuota("acct_a", { runtime: "claude", status: "allowed_warning", window: "five_hour", utilization: 0.9, resetsAt: T0 + 2 * HOUR, at: T0 + 60_000 });
  // Late, older event.
  expect(book.observeQuota("acct_a", { runtime: "claude", status: "allowed", window: "five_hour", utilization: 0.1, resetsAt: null, at: T0 + 30_000 })).toBe(false);
  book.observeQuota("acct_a", { runtime: "claude", status: "allowed", window: "seven_day", utilization: 0.2, resetsAt: T0 + 100 * HOUR, at: T0 });
  book.observeQuota("acct_b", { runtime: "claude", status: "allowed", window: "five_hour", utilization: 0.1, resetsAt: T0 + HOUR, at: T0 });

  const list = book.list(T0 + 120_000);
  expect(list).toHaveLength(3);
  expect(list.find((s) => s.account === "acct_a" && s.native === "five_hour")).toMatchObject({
    window: "five_hour", status: "allowed_warning", utilization: 0.9, limited: false, source: "event",
  });
  expect(list.find((s) => s.native === "seven_day")).toMatchObject({ window: "weekly", utilization: 0.2 });
});

test("rejected events set `limited` until the reset passes; missing fields carry over", () => {
  const book = new RateLimitBook();
  book.observeQuota("acct_a", { runtime: "claude", status: "allowed", window: "five_hour", utilization: 0.95, resetsAt: T0 + HOUR, at: T0 });
  // A rejection without utilization/reset keeps the still-pending reset.
  book.observeQuota("acct_a", { runtime: "claude", status: "rejected", window: "five_hour", utilization: null, resetsAt: null, at: T0 + 1000 });
  const [state] = book.list(T0 + 2000);
  expect(state).toMatchObject({ status: "rejected", limited: true, resetAt: T0 + HOUR, utilization: 0.95 });
  expect(book.accountLimits(T0 + 2000)).toEqual([
    { account: "acct_a", runtime: "claude", limited: { window: "five_hour", resetAt: T0 + HOUR } },
  ]);
  // After the reset the window is no longer limited and the old utilization is meaningless.
  const [after] = book.list(T0 + HOUR);
  expect(after).toMatchObject({ limited: false, utilization: null });
  expect(book.accountLimits(T0 + HOUR)).toEqual([{ account: "acct_a", runtime: "claude", limited: null }]);
});

test("observations without a reset expire after 15 minutes", () => {
  const book = new RateLimitBook();
  book.observeQuota("acct_a", { runtime: "codex", status: "rejected", window: "codex:secondary", windowMinutes: 10_080,
    utilization: 1, resetsAt: null, at: T0 });
  expect(book.list(T0 + 15 * 60_000 - 1)[0]).toMatchObject({ window: "weekly", limited: true, utilization: 1 });
  expect(book.list(T0 + 15 * 60_000)[0]).toMatchObject({ window: "weekly", limited: false, utilization: null });
});

test("account limit picks the window that resets last", () => {
  const book = new RateLimitBook();
  book.observeQuota("acct_a", { runtime: "claude", status: "rejected", window: "five_hour", utilization: 1, resetsAt: T0 + HOUR, at: T0 });
  book.observeQuota("acct_a", { runtime: "claude", status: "rejected", window: "seven_day", utilization: 1, resetsAt: T0 + 50 * HOUR, at: T0 });
  expect(book.accountLimits(T0)[0]?.limited).toEqual({ window: "weekly", resetAt: T0 + 50 * HOUR });
});

test("error text sets the reset only when no structured reset is pending", () => {
  const book = new RateLimitBook();
  const text = "You've hit your limit · resets 6pm (Asia/Tokyo)";
  // No structured value: the reset comes from the text.
  expect(book.observeLimitText("acct_a", "claude", text, T0)).toBe(Date.parse("2026-11-25T09:00:00Z"));
  expect(book.list(T0)[0]).toMatchObject({ native: "unknown", window: "unknown", status: "rejected", limited: true, source: "error_text", utilization: null });

  // A structured rejection with its own reset wins over a later text.
  const other = new RateLimitBook();
  other.observeQuota("acct_b", { runtime: "claude", status: "rejected", window: "five_hour", utilization: 1, resetsAt: T0 + 3 * HOUR, at: T0 });
  expect(other.observeLimitText("acct_b", "claude", text, T0 + 1000)).toBe(T0 + 3 * HOUR);
  expect(other.list(T0 + 1000)).toHaveLength(1);

  // Unparseable text still marks the account limited, with an unknown reset (no auto-resume).
  const third = new RateLimitBook();
  expect(third.observeLimitText("acct_c", "claude", "You've hit your limit", T0)).toBeNull();
  expect(third.accountLimits(T0)[0]?.limited).toEqual({ window: "unknown", resetAt: null });
});

test("Codex rate-limit objects: app-server camelCase and session-log snake_case", () => {
  const probe = codexRateLimitObservations("acct_x", {
    limitId: "codex", primary: { usedPercent: 13, windowDurationMins: 10_080, resetsAt: 1_796_041_258 }, secondary: null,
    rateLimitReachedType: null, spendControlReached: false,
  }, T0, "probe");
  expect(probe).toEqual([{
    account: "acct_x", runtime: "codex", native: "codex:primary", status: "allowed", utilization: 0.13,
    resetAt: 1_796_041_258_000, windowMinutes: 10_080, source: "probe", at: T0,
  }]);
  const log = codexRateLimitObservations("acct_x", {
    limit_id: "codex", primary: { used_percent: 100, window_minutes: 300, resets_at: 1_796_000_000 },
    secondary: { used_percent: 86, window_minutes: 10_080 }, rate_limit_reached_type: null,
  }, T0, "session_log");
  expect(log.map((o) => [o.native, o.status, o.windowMinutes])).toEqual([
    ["codex:primary", "rejected", 300],
    ["codex:secondary", "allowed_warning", 10_080],
  ]);
  expect(codexRateLimitObservations("acct_x", null, T0, "probe")).toEqual([]);

  // Feeding the probe, then a later adapter event without a window length, keeps the weekly mapping.
  const book = new RateLimitBook();
  for (const obs of probe) book.observe(obs);
  book.observeQuota("acct_x", { runtime: "codex", status: "allowed", window: "codex:primary", utilization: 0.2, resetsAt: 1_796_041_258_000, at: T0 + 1 });
  expect(book.list(T0 + 1)[0]).toMatchObject({ window: "weekly", windowMinutes: 10_080, utilization: 0.2, source: "event" });
});

test("round-trips through JSON and prunes stale entries", () => {
  const book = new RateLimitBook();
  book.observeQuota("acct_a", { runtime: "claude", status: "allowed", window: "five_hour", utilization: 0.5, resetsAt: T0 + HOUR, at: T0 });
  const copy = new RateLimitBook(JSON.parse(JSON.stringify(book.toJSON())));
  expect(copy.list(T0)).toEqual(book.list(T0));
  copy.prune(T0 + 30 * 86_400_000, 14 * 86_400_000);
  expect(copy.list(T0)).toEqual([]);
});


test("keyed model buckets replace the legacy view and account spend restrictions have no window reset", () => {
  const snapshot = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 18, resetsAt: 1000 } },
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 18, windowDurationMins: 10_080, resetsAt: 1000 } },
      codex_model: { secondary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 500 } },
    },
    spendControlReached: true,
  };
  const observations = codexProbeObservations("acct_fixture", snapshot, 100);
  expect(observations).toEqual([
    expect.objectContaining({ native: "codex:primary", status: "allowed", resetAt: 1_000_000 }),
    expect.objectContaining({ native: "codex_model:secondary", status: "rejected", resetAt: 500_000 }),
    expect.objectContaining({ native: "spend_control", status: "rejected", resetAt: null }),
  ]);
  const book = new RateLimitBook();
  for (const observation of observations) book.observe(observation);
  expect(book.accountLimits(100)[0]?.limited?.resetAt).toBeNull();
  for (const observation of codexProbeObservations("acct_fixture", { ...snapshot, spendControlReached: false }, 101)) {
    book.observe(observation);
  }
  expect(book.accountLimits(101)[0]?.limited?.resetAt).toBe(500_000);
});

const EARLY_RESET = Date.parse("2026-11-30T10:51:09+09:00");
const OLD_RESET = Date.parse("2026-12-04T00:38:00+09:00");
const NEXT_RESET = Date.parse("2026-12-07T10:51:00+09:00");
const weekly = (percent: number, reset: number) => ({
  limitId: "codex", primary: { usedPercent: percent, windowDurationMins: 10_080, resetsAt: reset / 1000 },
});

test("a keyed model allowance does not erase a separate account-wide Codex window", () => {
  const snapshot = { rateLimits: weekly(22, NEXT_RESET), rateLimitsByLimitId: {
    codex_model: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: OLD_RESET / 1000 } },
  } };
  const read = (value: Record<string, unknown>) => codexProbeObservations("acct_a", value, EARLY_RESET)
    .map(row => [row.native, row.utilization]);
  expect(read(snapshot)).toEqual([["codex_model:primary", 0.4], ["codex:primary", 0.22]]);
  expect(read({ ...snapshot, rateLimitsByLimitId: { ...snapshot.rateLimitsByLimitId, codex: weekly(30, NEXT_RESET) } }))
    .toEqual([["codex_model:primary", 0.4], ["codex:primary", 0.3]]);
  expect(read({ ...snapshot, rateLimits: { ...snapshot.rateLimits, limitId: "other" } }))
    .toEqual([["codex_model:primary", 0.4]]);
});

test("Codex ordinary denial adds no second block when a probe, notification, or rollout explains it", () => {
  const at = EARLY_RESET - 5_000;
  const id = "acct_a";
  const denied = codexProbeObservations(id, { ordinaryUsageAllowed: false, rateLimits: weekly(100, OLD_RESET) }, at);
  expect(denied.map(row => row.native)).toEqual(["codex:primary"]);
  for (const source of ["event", "session_log"] as const) {
    const [window] = codexRateLimitObservations(id, weekly(100, OLD_RESET), at - 1, source);
    const [unscoped] = codexProbeObservations(id, { ordinaryUsageAllowed: false }, at);
    for (const sequence of [[window!, unscoped!], [unscoped!, window!]]) {
      const book = new RateLimitBook();
      for (const observation of sequence) book.observe(observation);
      expect(book.list(at).map(row => row.native)).toEqual(["codex:primary"]);
      expect(book.accountLimits(at)[0]?.limited).toEqual({ window: "weekly", resetAt: OLD_RESET });
      expect(book.accountLimits(OLD_RESET)[0]?.limited).toBeNull();
    }
  }
});

test("Codex early reset retires late rollout snapshots and the ordinary denial within the same account", () => {
  const late = Date.parse("2026-11-30T10:51:37+09:00");
  const id = "acct_a";
  const [reset] = codexRateLimitObservations(id, weekly(0, NEXT_RESET), EARLY_RESET, "session_log");
  const [stale] = codexRateLimitObservations(id, weekly(100, OLD_RESET), late, "session_log");
  const [denial] = codexProbeObservations(id, { ordinaryUsageAllowed: false }, EARLY_RESET - 1);
  const full = { ...stale!, at: EARLY_RESET - 5_000 };
  for (const sequence of [[full, denial!, reset!, stale!], [full, denial!, stale!, reset!]]) {
    const book = new RateLimitBook();
    for (const observation of sequence) book.observe(observation);
    expect(book.list(late)).toEqual([expect.objectContaining({ status: "allowed", utilization: 0, resetAt: NEXT_RESET })]);
    expect(book.accountLimits(late)[0]?.limited).toBeNull();

    // Switching accounts gives a legitimate shorter reset its own slot.
    book.observe({ ...stale!, account: "acct_b" });
    expect(book.accountLimits(late).map(row => [row.account, row.limited?.resetAt ?? null]))
      .toEqual([["acct_a", null], ["acct_b", OLD_RESET]]);
    // The current app-server can also authoritatively revise an existing account's reset.
    book.observe({ ...stale!, source: "probe", at: late + 1 });
    expect(book.accountLimits(late + 1)[0]?.limited?.resetAt).toBe(OLD_RESET);
  }
});

test("an unrelated Codex bucket cannot clear a genuine ordinary account denial", () => {
  const id = "acct_a";
  const book = new RateLimitBook();
  for (const observation of codexProbeObservations(id, { ordinaryUsageAllowed: false }, EARLY_RESET - 1)) book.observe(observation);
  for (const observation of codexRateLimitObservations(id, weekly(0, NEXT_RESET), EARLY_RESET, "event", "codex_other")) book.observe(observation);
  expect(book.accountLimits(EARLY_RESET)[0]?.limited).toEqual({ window: "unknown", resetAt: null });
  const probe = codexProbeObservations(id, { rateLimitsByLimitId: { codex_other: weekly(0, NEXT_RESET) } }, EARLY_RESET + 1);
  book.replaceProbeWindows("codex", id, probe);
  for (const observation of probe) book.observe(observation);
  expect(book.accountLimits(EARLY_RESET + 1)[0]?.limited).toEqual({ window: "unknown", resetAt: null });
  for (const observation of codexProbeObservations(id, { ordinaryUsageAllowed: true }, EARLY_RESET + 2)) book.observe(observation);
  expect(book.accountLimits(EARLY_RESET + 2)[0]?.limited).toBeNull();
});

test("a fresh Codex window leaves an independently reported spend-control block in place", () => {
  const id = "acct_a";
  const book = new RateLimitBook();
  for (const observation of codexProbeObservations(id, { spendControlReached: true }, EARLY_RESET - 1)) book.observe(observation);
  const observations = codexProbeObservations(id, { rateLimits: weekly(0, NEXT_RESET), ordinaryUsageAllowed: true }, EARLY_RESET);
  book.replaceProbeWindows("codex", id, observations);
  for (const observation of observations) book.observe(observation);
  expect(book.accountLimits(EARLY_RESET)[0]?.limited).toEqual({ window: "unknown", resetAt: null });
  for (const observation of codexProbeObservations(id, { spendControlReached: false }, EARLY_RESET + 1)) book.observe(observation);
  expect(book.accountLimits(EARLY_RESET + 1)[0]?.limited).toBeNull();
});
