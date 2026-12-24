// The one place that turns a reset time into words (Desktop-Usage-Limit, Desktop-Statusbar): the clock alone for a reset
// today, 明天 for tomorrow, the weekday within a week, else the date. Pure and free of UI imports, so tests can pin it.
// `zone` is an IANA time zone; left out it is the device's own, which is what every caller wants. Tests inject a zone
// and a clock (`now`) so DST and midnight edges are deterministic.

const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (n: number) => String(n).padStart(2, "0");

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

const formats = new Map<string, Intl.DateTimeFormat>();

/** The calendar fields of `t` in `zone` (the device's zone when absent). */
function partsOf(t: number, zone?: string): Parts {
  if (!zone) {
    const d = new Date(t);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      weekday: d.getDay(),
    };
  }
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(zone, format);
  }
  const fields = format.formatToParts(t);
  const value = (type: string) => Number(fields.find(part => part.type === type)?.value);
  const [year, month, day] = [value("year"), value("month"), value("day")];
  return {
    year,
    month,
    day,
    hour: value("hour") % 24,
    minute: value("minute"),
    second: value("second") % 60,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** `HH:mm`. */
export function clockText(t: number, zone?: string): string {
  const p = partsOf(t, zone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** Whole calendar days from `now`'s date to `t`'s date, counted on the calendar so a 23 or 25 hour day (DST) is still one day. */
export function calendarDays(t: number, now: number, zone?: string): number {
  const a = partsOf(t, zone);
  const b = partsOf(now, zone);
  return Math.round((Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(b.year, b.month - 1, b.day)) / 86_400_000);
}

/** "12月4日 00:38": the date and the clock, no spaces. */
export function dateClockText(t: number, zone?: string): string {
  const p = partsOf(t, zone);
  return `${p.month}月${p.day}日 ${clockText(t, zone)}`;
}

/** The local calendar date and weekday, including the year when it differs from today's. */
export function dateWeekdayClockText(t: number, now: number, zone?: string): string {
  const p = partsOf(t, zone);
  const year = p.year === partsOf(now, zone).year ? "" : `${p.year}年`;
  return `${year}${p.month}月${p.day}日 ${WEEKDAY[p.weekday]} ${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * "18:00" today, "明天 09:00", "周五 18:00" within a week, else "12月3日 18:00". A time that is not a finite number is
 * unknown, never `NaN月…`. A reset on an earlier day than today has passed and says so: "已过 12月3日 10:00" (a time
 * earlier today stays the bare clock: it is today's, and a scheduled continue may be a few seconds past its reset).
 */
export function resetText(t: number | null, now: number, zone?: string): string {
  if (t === null || !Number.isFinite(t) || !Number.isFinite(now)) return "重置时间未知";
  const days = calendarDays(t, now, zone);
  if (days < 0) return `已过 ${dateClockText(t, zone)}`;
  if (days === 0) return clockText(t, zone);
  if (days === 1) return `明天 ${clockText(t, zone)}`;
  if (days > 1 && days < 7) return `${WEEKDAY[partsOf(t, zone).weekday]} ${clockText(t, zone)}`;
  return dateClockText(t, zone);
}

/** A time in the past ("上次 14:02"): the clock today, with the date once it is an earlier day. */
export function pastClockText(t: number, now: number, zone?: string): string {
  if (!Number.isFinite(t) || !Number.isFinite(now)) return "时间未知";
  return calendarDays(t, now, zone) === 0 ? clockText(t, zone) : dateClockText(t, zone);
}

/** Full local date and time ("2026年12月1日 14:05:30") for hover tooltips and message details. */
export function fullDateTimeText(t: number, zone?: string): string {
  if (!Number.isFinite(t) || t <= 0) return "";
  const p = partsOf(t, zone);
  return `${p.year}年${p.month}月${p.day}日 ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** Compact label and full tooltip for a message timestamp; null when the message has no valid time. */
export function messageTimeParts(
  ts: number | undefined,
  now = Date.now(),
  zone?: string,
): { compact: string; full: string } | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return {
    compact: pastClockText(ts, now, zone),
    full: fullDateTimeText(ts, zone),
  };
}
