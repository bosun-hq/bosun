import { describe, expect, test } from "bun:test";
import { claudeUsageObservations } from "./claude-usage.ts";
import { RateLimitBook } from "./ratelimits.ts";

const ACCOUNT = "acct_" + "a".repeat(26);
const AT = Date.parse("2026-12-01T12:00:00Z");
const RESET = "2026-12-01T17:00:00Z";

describe("claudeUsageObservations", () => {
  test("sets rejected status when utilization >= 100 or data.status === rejected, never hardcoding allowed", () => {
    const obs = claudeUsageObservations(ACCOUNT, {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 100, resets_at: RESET, status: "allowed" },
        seven_day: { utilization: 92, resets_at: RESET, status: "rejected" },
        seven_day_opus: { utilization: 88, resets_at: RESET },
        seven_day_sonnet: { utilization: 25, resets_at: RESET },
        seven_day_haiku: { status: "rejected", resets_at: RESET },
      },
    }, AT);

    expect(obs).toEqual([
      { account: ACCOUNT, runtime: "claude", native: "five_hour", status: "rejected", utilization: 1, resetAt: Date.parse(RESET), source: "probe", at: AT },
      { account: ACCOUNT, runtime: "claude", native: "seven_day", status: "rejected", utilization: 0.92, resetAt: Date.parse(RESET), source: "probe", at: AT },
      { account: ACCOUNT, runtime: "claude", native: "seven_day_opus", status: "allowed_warning", utilization: 0.88, resetAt: Date.parse(RESET), source: "probe", at: AT },
      { account: ACCOUNT, runtime: "claude", native: "seven_day_sonnet", status: "allowed", utilization: 0.25, resetAt: Date.parse(RESET), source: "probe", at: AT },
      { account: ACCOUNT, runtime: "claude", native: "seven_day_haiku", status: "rejected", utilization: null, resetAt: Date.parse(RESET), source: "probe", at: AT },
    ]);

    const book = new RateLimitBook();
    for (const item of obs) book.observe(item);
    const states = new Map(book.list(AT).map(row => [row.native, row]));
    expect(states.get("five_hour")?.limited).toBe(true);
    expect(states.get("seven_day")?.limited).toBe(true);
    expect(states.get("seven_day_opus")?.limited).toBe(false);
    expect(states.get("seven_day_haiku")?.limited).toBe(true);
  });

  test("recognizes seven_day_fable, seven_day_mythos, and seven_day_haiku windows", () => {
    const obs = claudeUsageObservations(ACCOUNT, {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 10, resets_at: RESET },
        seven_day: { utilization: 20, resets_at: RESET },
        seven_day_opus: { utilization: 30, resets_at: RESET },
        seven_day_sonnet: { utilization: 40, resets_at: RESET },
        seven_day_fable: { utilization: 50, resets_at: RESET },
        seven_day_mythos: { utilization: 60, resets_at: RESET },
        seven_day_haiku: { utilization: 70, resets_at: RESET },
      },
    }, AT);

    expect(obs.map(item => item.native)).toEqual([
      "five_hour",
      "seven_day",
      "seven_day_opus",
      "seven_day_sonnet",
      "seven_day_fable",
      "seven_day_mythos",
      "seven_day_haiku",
    ]);
  });
});
