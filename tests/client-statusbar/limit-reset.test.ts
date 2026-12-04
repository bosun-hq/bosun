import { expect, test } from "bun:test";
import { formatLimitReset } from "../../apps/client/src/data/limitReset";

const auckland = { timeZone: "Pacific/Auckland" };
const newYork = { timeZone: "America/New_York" };

test("weekly resets keep the countdown and show the local date, weekday and time", () => {
  const now = Date.parse("2026-11-30T18:30:00+13:00");
  const reset = Date.parse("2026-12-07T14:30:00+13:00");
  expect(formatLimitReset(reset, now, auckland)).toEqual({
    countdown: "6 天 20 小时后重置", date: "12月7日 周一 14:30",
  });
});

test("short resets use the local calendar across midnight and month end", () => {
  const now = Date.parse("2026-11-30T23:50:00+13:00");
  expect(formatLimitReset(now + 1, now, auckland)).toEqual({ countdown: "不到 1 分钟后重置", date: "今天 23:50" });
  expect(formatLimitReset(Date.parse("2026-12-01T00:05:00+13:00"), now, auckland)).toEqual({
    countdown: "15 分钟后重置", date: "明天 00:05",
  });
});

test("a long reset includes the year only if the local year changes", () => {
  const reset = Date.parse("2027-01-01T00:05:00+13:00");
  expect(formatLimitReset(reset, Date.parse("2026-12-30T09:00:00+13:00"), auckland).date).toBe("2027年1月1日 周五 00:05");
  expect(formatLimitReset(reset, Date.parse("2026-12-31T23:55:00+13:00"), auckland).date).toBe("明天 00:05");
  expect(formatLimitReset(Date.parse("2027-01-02T09:00:00+13:00"), reset, auckland).date).toBe("1月2日 周六 09:00");
});

test("exactly 24 hours uses a relative day, one millisecond more uses the date", () => {
  const now = Date.parse("2026-12-06T14:30:00+13:00");
  const next = Date.parse("2026-12-07T14:30:00+13:00");
  expect(formatLimitReset(next, now, auckland)).toEqual({ countdown: "1 天后重置", date: "明天 14:30" });
  expect(formatLimitReset(next + 1, now, auckland)).toEqual({ countdown: "1 天后重置", date: "12月7日 周一 14:30" });
});

test("spring-forward skips an hour and can cross two midnights in under 24 hours", () => {
  const beforeJump = Date.parse("2026-03-08T01:50:00-05:00");
  expect(formatLimitReset(Date.parse("2026-03-08T03:10:00-04:00"), beforeJump, newYork)).toEqual({
    countdown: "20 分钟后重置", date: "今天 03:10",
  });
  const saturdayNight = Date.parse("2026-03-07T23:45:00-05:00");
  expect(formatLimitReset(Date.parse("2026-03-09T00:15:00-04:00"), saturdayNight, newYork)).toEqual({
    countdown: "23 小时 30 分钟后重置", date: "后天 00:15",
  });
});

test("fall-back repeats the hour and can leave a 24-hour reset on the same local date", () => {
  const beforeRepeat = Date.parse("2026-11-01T01:50:00-04:00");
  expect(formatLimitReset(Date.parse("2026-11-01T01:10:00-05:00"), beforeRepeat, newYork)).toEqual({
    countdown: "20 分钟后重置", date: "今天 01:10",
  });
  const midnight = Date.parse("2026-11-01T00:15:00-04:00");
  expect(formatLimitReset(Date.parse("2026-11-01T23:15:00-05:00"), midnight, newYork)).toEqual({
    countdown: "1 天后重置", date: "今天 23:15",
  });
});

test("omitting the zone uses the device's local calendar", () => {
  const now = new Date(2026, 6, 14, 23, 50).getTime();
  const next = new Date(2026, 6, 15, 0, 5).getTime();
  expect(formatLimitReset(next, now).date).toBe("明天 00:05");
});

test("elapsed resets wait for an update and invalid timestamps have no date", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  for (const at of [now - 1, now]) {
    expect(formatLimitReset(at, now)).toEqual({ countdown: "待更新", date: null });
  }
  for (const at of [undefined, null, NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
    expect(formatLimitReset(at, now)).toEqual({ countdown: "重置时间未知", date: null });
  }
  expect(formatLimitReset(now, NaN)).toEqual({ countdown: "重置时间未知", date: null });
});
