// Edges of the quota words: a window that says nothing, the strip's honesty about auto-continue while it shows a
// display-only reset, odd times, and the update line's date format (pure, no UI).
import { describe, expect, test } from "bun:test";
import { pastClockText, resetText } from "../../apps/client/src/data/reset-time";
import { stripWords } from "../../apps/client/src/data/strip-words";
import { projectQuotaStatus, quotaStaleLine, quotaState, quotaUpdatedText } from "../../apps/client/src/data/status";
import type { MachineQuota } from "../../apps/client/src/data/usage-quota";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TOKYO = "Asia/Tokyo";
const tokyo = (month: number, day: number, hour: number, minute = 0) => Date.UTC(2026, month - 1, day, hour - 9, minute);
const now = tokyo(12, 1, 11, 5);

type Win = { window: "five_hour" | "weekly" | "primary" | "secondary" | "unknown"; remaining: number | null; resetAt: number | null; observedAt?: number; limited: boolean };
const quota = (windows: Win[]): MachineQuota[] => [{
  id: "mac", name: "Mac", state: "reported",
  runtimes: [{ runtime: "Claude Code", accountCount: 1, login: "logged_in", windows }],
}];

describe("a window that reports nothing", () => {
  test("no share, no reset and no observation: dropped, the account stays 额度未知", () => {
    const [none] = projectQuotaStatus(quota([{ window: "five_hour", remaining: null, resetAt: null, limited: false }]), now);
    expect(none!.windows).toEqual([]);
    expect(quotaState(none!)).toBe("unknown");
    expect(quotaStaleLine(none!, now)).toBe("");
  });

  test("a reset alone or an observation alone keeps the window", () => {
    const [reset] = projectQuotaStatus(quota([{ window: "five_hour", remaining: null, resetAt: now + HOUR, limited: false }]), now);
    expect(reset!.windows).toHaveLength(1);
    const [seen] = projectQuotaStatus(quota([{ window: "five_hour", remaining: null, resetAt: null, observedAt: now - MIN, limited: false }]), now);
    expect(seen!.windows).toHaveLength(1);
  });

  test("a limited window with nothing else is still the block, though it is not drawn as a row", () => {
    const [limited] = projectQuotaStatus(quota([{ window: "unknown", remaining: null, resetAt: null, limited: true }]), now);
    expect(limited!.windows).toEqual([]);
    expect(quotaState(limited!)).toBe("limited");
  });
});

describe("the composer strip while a display-only reset is shown", () => {
  const weeklyReset = now + 3 * DAY + 13 * HOUR;
  const limit = (resetAt: number | null, displayResetAt?: number | null) => ({
    account: "a", window: "unknown" as const, resetAt, ...(displayResetAt !== undefined && { displayResetAt }),
    autoResume: false, resumeAt: null, attempts: 0, run: "", since: now,
  });
  const words = (l: ReturnType<typeof limit>) => stripWords({ kind: "limited", limit: l, account: null }, now, 0, "Mac")[1];

  test("an unknown trusted reset keeps saying nothing continues by itself", () => {
    const line = words(limit(null, weeklyReset));
    expect(line).toContain("3 天 13 小时后");
    expect(line.endsWith(" · 不会自动继续")).toBe(true);
  });

  test("with no reset at all the existing wording stands, and a trusted reset has no disclaimer", () => {
    expect(words(limit(null))).toBe("重置时间未知，不会自动继续");
    expect(words(limit(weeklyReset, weeklyReset))).not.toContain("不会自动继续");
  });
});

describe("odd times", () => {
  test("a time that is not a number is unknown, never NaN", () => {
    expect(resetText(Number.NaN, now, TOKYO)).toBe("重置时间未知");
    expect(resetText(Number.POSITIVE_INFINITY, now, TOKYO)).toBe("重置时间未知");
    expect(resetText(now, Number.NaN, TOKYO)).toBe("重置时间未知");
    expect(pastClockText(Number.NaN, now, TOKYO)).not.toContain("NaN");
  });

  test("a reset on an earlier day says it has passed; one earlier today is the bare clock", () => {
    expect(resetText(tokyo(12, 1, 10, 0), now, TOKYO)).toBe("10:00");
    expect(resetText(tokyo(11, 30, 10, 0), now, TOKYO)).toBe("已过 11月30日 10:00");
    expect(resetText(tokyo(11, 3, 10, 0), now, TOKYO)).toBe("已过 11月3日 10:00");
  });

  test("the update line uses the reset text's date format, without spaces", () => {
    expect(quotaUpdatedText(tokyo(12, 1, 10, 51), now, TOKYO)).toBe("更新于 10:51");
    expect(quotaUpdatedText(tokyo(11, 30, 22, 4), now, TOKYO)).toBe("更新于 11月30日 22:04");
    expect(quotaUpdatedText(null, now, TOKYO)).toBe("更新时间未知");
    expect(quotaUpdatedText(Number.NaN, now, TOKYO)).toBe("更新时间未知");
  });
});
