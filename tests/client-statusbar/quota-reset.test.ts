// What the quota popover, the bar's chip and the strip say about a reset and about a window with no share (pure, no UI):
//  - a limited window with no reset never hides the weekly window's known reset (words only; the continue logic stays conservative),
//  - a reset that is not today carries its day, from one formatter with an injectable clock and zone,
//  - a window that reported a reset and an observation but no remaining share keeps both and leaves only the percentage unknown.
import { describe, expect, test } from "bun:test";
import { stripState, DEFAULT_LIMIT_SETTINGS } from "../../apps/client/src/data/limits";
import { calendarDays, clockText, pastClockText, resetText } from "../../apps/client/src/data/reset-time";
import {
  knownWindows, lastSeenText, limitedDisplayReset, limitedResetText, limitedText, projectQuotaStatus, quotaStaleLine, quotaState, quotaWindowRow,
  runtimeAccounts, type StatusAccount,
} from "../../apps/client/src/data/status";
import type { MachineQuota } from "../../apps/client/src/data/usage-quota";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TOKYO = "Asia/Tokyo";
const NEW_YORK = "America/New_York";
/** A wall-clock time in Tokyo (UTC+9, no DST), as an instant. */
const tokyo = (month: number, day: number, hour: number, minute = 0) => Date.UTC(2026, month - 1, day, hour - 9, minute);

const quota = (windows: Parameters<typeof runtime>[0]): MachineQuota[] => [{ id: "mac", name: "Mac", state: "reported", runtimes: [runtime(windows)] }];
function runtime(windows: { window: "five_hour" | "weekly" | "primary" | "secondary" | "unknown"; remaining: number | null; resetAt: number | null; observedAt?: number; limited: boolean }[]) {
  return { runtime: "Claude Code" as const, accountCount: 1, login: "logged_in" as const, windows };
}

describe("a limited account's reset", () => {
  const now = tokyo(12, 1, 12);
  const weeklyReset = now + 3 * DAY + 13 * HOUR;

  test("the account-level entry with no reset does not hide the weekly window's known reset", () => {
    const [account] = projectQuotaStatus(quota([
      { window: "unknown", remaining: 0, resetAt: null, observedAt: now, limited: true },
      { window: "weekly", remaining: 0, resetAt: weeklyReset, observedAt: now, limited: true },
    ]), now);
    expect(limitedDisplayReset([
      { limited: true, resetAt: null }, { limited: true, resetAt: weeklyReset },
    ], now)).toBe(weeklyReset);
    expect(limitedResetText(account!, now, TOKYO)).toBe(`${resetText(weeklyReset, now, TOKYO)} 重置`);
    expect(limitedText(account!, now, TOKYO)).not.toContain("重置时间未知");
    expect(limitedText(account!, now, TOKYO)).toBe("已达上限 · 周六 01:00 重置");
  });

  test("the order the daemon lists the windows in does not matter", () => {
    const windows = [
      { window: "weekly" as const, remaining: 0, resetAt: weeklyReset, observedAt: now, limited: true },
      { window: "unknown" as const, remaining: 0, resetAt: null, observedAt: now, limited: true },
    ];
    for (const order of [windows, [...windows].reverse()]) {
      const [account] = projectQuotaStatus(quota(order), now);
      expect(limitedResetText(account!, now, TOKYO)).toBe("周六 01:00 重置");
    }
  });

  test("the continue logic's input stays conservative: a null reset still wins, nothing is scheduled from the weekly reset", () => {
    const [account] = projectQuotaStatus(quota([
      { window: "weekly", remaining: 0, resetAt: weeklyReset, observedAt: now, limited: true },
      { window: "unknown", remaining: 0, resetAt: null, observedAt: now, limited: true },
    ]), now);
    expect(account!.limited?.resetAt).toBeNull();
    expect(account!.limited?.displayResetAt).toBe(weeklyReset);
    // The strip's hint is built from `resetAt`: it stays a plain limit (no schedule, no "ready"), as before.
    const hint = { account: account!.account, window: account!.limited!.window, resetAt: null, autoResume: false, resumeAt: null, attempts: 0, run: "", since: now };
    expect(stripState({ limit: hint, account: knownWindows(account!), settings: DEFAULT_LIMIT_SETTINGS, dismissed: new Set(), now })?.kind).toBe("limited");
  });

  test("two limited windows with known resets: the later one, since the account is blocked until the last lifts", () => {
    const windows = [
      { window: "five_hour" as const, remaining: 0, resetAt: now + 2 * HOUR, observedAt: now, limited: true },
      { window: "weekly" as const, remaining: 0, resetAt: weeklyReset, observedAt: now, limited: true },
    ];
    for (const order of [windows, [...windows].reverse()]) {
      const [account] = projectQuotaStatus(quota(order), now);
      expect(account!.limited?.resetAt).toBe(weeklyReset);
      expect(account!.limited?.displayResetAt).toBe(weeklyReset);
      expect(limitedResetText(account!, now, TOKYO)).toBe("周六 01:00 重置");
    }
  });

  test("one known reset and one null: the known one, in either order; a limited window whose reset passed is ignored", () => {
    const known = { limited: true, resetAt: now + 2 * HOUR };
    const unknown = { limited: true, resetAt: null };
    expect(limitedDisplayReset([known, unknown], now)).toBe(now + 2 * HOUR);
    expect(limitedDisplayReset([unknown, known], now)).toBe(now + 2 * HOUR);
    expect(limitedDisplayReset([{ limited: true, resetAt: now - HOUR }, known], now)).toBe(now + 2 * HOUR);
    // An unlimited window's reset is not part of the block.
    expect(limitedDisplayReset([unknown, { limited: false, resetAt: now + 9 * DAY }], now)).toBeNull();
  });

  test("a null reset alone, and an old daemon's shape (no displayResetAt), say the time is unknown", () => {
    const [account] = projectQuotaStatus(quota([{ window: "unknown", remaining: 0, resetAt: null, observedAt: now, limited: true }]), now);
    expect(account!.limited).toEqual({ window: "unknown", resetAt: null, displayResetAt: null });
    expect(limitedText(account!, now, TOKYO)).toBe("已达上限 · 重置时间未知");
    const old = { limited: { window: "weekly" as const, resetAt: null } };
    expect(limitedText(old, now, TOKYO)).toBe("已达上限 · 重置时间未知");
    expect(limitedText({ limited: { window: "weekly", resetAt: weeklyReset } }, now, TOKYO)).toBe("已达上限 · 周六 01:00 重置");
    expect(limitedResetText({ limited: null }, now, TOKYO)).toBe("重置时间未知");
  });

  test("a limited window whose reset has passed is not a known reset ahead", () => {
    expect(limitedDisplayReset([{ limited: true, resetAt: now - HOUR }, { limited: true, resetAt: null }], now)).toBeNull();
    expect(limitedDisplayReset([{ limited: false, resetAt: now + HOUR }], now)).toBeNull();
  });
});

describe("resetText: one formatter, an injectable clock and zone", () => {
  test("a reset at 00:38 tomorrow is tomorrow, not tonight", () => {
    const now = tokyo(12, 3, 22, 10);
    expect(resetText(tokyo(12, 4, 0, 38), now, TOKYO)).toBe("明天 00:38");
    expect(resetText(tokyo(12, 4, 0, 38), now, TOKYO)).not.toBe("00:38");
  });

  test("today keeps the bare clock: 23:59 tonight and 00:00 this morning's midnight", () => {
    const now = tokyo(12, 3, 9);
    expect(resetText(tokyo(12, 3, 23, 59), now, TOKYO)).toBe("23:59");
    expect(resetText(tokyo(12, 3, 0, 0), tokyo(12, 3, 0, 0), TOKYO)).toBe("00:00");
    expect(resetText(tokyo(12, 4, 0, 0), now, TOKYO)).toBe("明天 00:00");
  });

  test("a reset a few days ahead names the weekday, a farther one the date", () => {
    const now = tokyo(11, 20, 10);
    expect(resetText(tokyo(11, 22, 18), now, TOKYO)).toBe("周日 18:00");
    expect(resetText(tokyo(12, 4, 0, 38), now, TOKYO)).toBe("12月4日 00:38");
    expect(resetText(tokyo(12, 4, 0, 38), tokyo(11, 27, 0, 38), TOKYO)).toBe("12月4日 00:38");
    // Exactly 24 hours and a minute later but the same calendar day is still today; 24 hours across midnight is tomorrow.
    expect(resetText(tokyo(12, 4, 0, 38), tokyo(12, 3, 0, 40), TOKYO)).toBe("明天 00:38");
  });

  test("an unknown reset says so", () => {
    expect(resetText(null, tokyo(12, 3, 9), TOKYO)).toBe("重置时间未知");
  });

  test("days are counted on the calendar across a DST change (a 23 hour day is still one day)", () => {
    // New York springs forward on 2026-03-08 at 02:00. 09:00 on the 7th to 09:00 on the 8th is 23 hours.
    const seventh = Date.UTC(2026, 2, 7, 14, 0); // 09:00 EST
    const eighth = Date.UTC(2026, 2, 8, 13, 0); // 09:00 EDT
    expect(eighth - seventh).toBe(23 * HOUR);
    expect(calendarDays(eighth, seventh, NEW_YORK)).toBe(1);
    expect(resetText(eighth, seventh, NEW_YORK)).toBe("明天 09:00");
    expect(clockText(eighth, NEW_YORK)).toBe("09:00");
    // 00:30 on the 8th (EST) viewed at 23:50 on the 7th is tomorrow, 40 minutes later.
    expect(resetText(Date.UTC(2026, 2, 8, 5, 30), Date.UTC(2026, 2, 8, 4, 50), NEW_YORK)).toBe("明天 00:30");
  });

  test("a time in the past gets its date once it is an earlier day", () => {
    const now = tokyo(12, 3, 9);
    expect(pastClockText(tokyo(12, 3, 1, 2), now, TOKYO)).toBe("01:02");
    expect(pastClockText(tokyo(12, 2, 23, 59), now, TOKYO)).toBe("12月2日 23:59");
    expect(lastSeenText(tokyo(12, 2, 14, 2), now, TOKYO)).toBe("上次 12月2日 14:02");
    expect(lastSeenText(tokyo(12, 3, 8, 30), now, TOKYO)).toBe("上次 08:30");
  });
});

describe("a window that reports no remaining share", () => {
  const now = tokyo(12, 1, 11, 5);
  const observed = tokyo(12, 1, 10, 51);
  const reset = tokyo(12, 1, 13, 40);
  const allowed = [{ window: "five_hour" as const, remaining: null, resetAt: reset, observedAt: observed, limited: false }];

  test("Claude allowed, resets 13:40, observed 10:51: the window is kept with the reset and the observation, and no number", () => {
    const [account] = projectQuotaStatus(quota(allowed), now);
    expect(account!.windows).toHaveLength(1);
    const [window] = account!.windows;
    expect(window).toMatchObject({ window: "five_hour", used: null, resetAt: reset, observedAt: observed });
    expect(account!.updatedAt).toBe(observed);
    const row = quotaWindowRow(window!, "5 小时", now);
    expect(row.percent).toBe("—");
    expect(row.percent).not.toMatch(/\d/);
    expect(row.reset).toBe("5 小时 · 2h35m");
    expect(quotaStaleLine(account!, now)).toBe(`更新于 ${clockText(observed)}`);
    expect(quotaState(account!)).toBe("normal");
    expect(account!.limited).toBeNull();
  });

  test("the update time is shown even while the observation is fresh, and 更新时间未知 only when there is none", () => {
    expect(quotaStaleLine(projectQuotaStatus(quota(allowed), now)[0]!, now)).toMatch(/^更新于 \d\d:\d\d$/);
    const noTime = projectQuotaStatus(quota([{ window: "five_hour", remaining: null, resetAt: reset, limited: false }]), now)[0]!;
    expect(quotaStaleLine(noTime, now)).toBe("更新时间未知");
    expect(quotaWindowRow(noTime.windows[0]!, "5 小时", now).percent).toBe("—");
  });

  test("a known window beside it keeps its number; the unknown one is never 0% or 100%", () => {
    const [account] = projectQuotaStatus(quota([
      { window: "five_hour", remaining: null, resetAt: reset, observedAt: observed, limited: false },
      { window: "weekly", remaining: 0.41, resetAt: now + 3 * DAY, observedAt: observed, limited: false },
    ]), now);
    expect(account!.windows.map((w) => quotaWindowRow(w, "x", now).percent)).toEqual(["—", "59%"]);
    expect(account!.windows[0]!.used).toBeNull();
    expect(knownWindows(account!).windows.map((w) => w.window)).toEqual(["weekly"]);
  });

  test("an unknown share does not make an account look urgent", () => {
    const [account] = projectQuotaStatus(quota(allowed), now);
    expect(runtimeAccounts([account!])).toHaveLength(1);
    expect(quotaState({ ...account!, windows: [{ ...account!.windows[0]!, used: null }] } as StatusAccount)).toBe("normal");
  });
});
