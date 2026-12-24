import { calendarDays, clockText, dateWeekdayClockText } from "./reset-time.ts";

/** "1 小时 20 分钟后", "4 天 7 小时后", "不到 1 分钟后". */
export function untilText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return "不到 1 分钟后";
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return h > 0 ? `${d} 天 ${h} 小时后` : `${d} 天后`;
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`;
  return `${m} 分钟后`;
}

/** A quota window's reported reset, in the device's time zone unless a zone is supplied. */
export function formatLimitReset(
  resetAtMs: number | null | undefined,
  nowMs: number,
  opts?: { timeZone?: string },
): { countdown: string; date: string | null } {
  if (
    resetAtMs == null ||
    !Number.isFinite(new Date(resetAtMs).getTime()) ||
    !Number.isFinite(new Date(nowMs).getTime())
  ) {
    return { countdown: "重置时间未知", date: null };
  }
  const remaining = resetAtMs - nowMs;
  if (remaining <= 0) return { countdown: "待更新", date: null };

  const countdown = `${untilText(remaining)}重置`;
  const zone = opts?.timeZone;
  if (remaining <= 24 * 60 * 60 * 1000) {
    // A spring-forward day can put two local midnights inside 24 elapsed hours.
    const day = ["今天", "明天", "后天"][calendarDays(resetAtMs, nowMs, zone)];
    if (day) return { countdown, date: `${day} ${clockText(resetAtMs, zone)}` };
  }
  return { countdown, date: dateWeekdayClockText(resetAtMs, nowMs, zone) };
}
