// Reset time from a runtime's limit error text, e.g. Claude's
//   "You've hit your limit · resets 6pm (Asia/Tokyo)"
//   "You've hit your weekly limit · resets Nov 27, 9am (America/New_York)"
// Used only when no structured `resetsAt` exists (#116 "Runtime sources"); the text is never parsed for
// anything other than the reset time and is never stored.

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const RESET_AT =
  /\bresets?\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s*\(([^)]+)\))?/i;
const RESET_IN = /\bresets?\s+in\s+((?:\d+\s*(?:d|days?|h|hrs?|hours?|m|mins?|minutes?)\s*)+)/i;
const LEGACY_EPOCH = /\|(\d{10}|\d{13})\b/;

function validTimeZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** Machine time zone (IANA name). */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function wallClock(epochMs: number, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(epochMs);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

/** Epoch ms of a wall-clock time in `timeZone` (DST gaps resolve forward, overlaps to the first). */
export function zonedTimeToEpoch(clock: WallClock, timeZone: string): number {
  const target = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const seen = wallClock(guess, timeZone);
    const seenUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
    const delta = target - seenUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

function addDays(clock: WallClock, days: number): WallClock {
  const d = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + days));
  return { ...clock, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function durationMs(text: string): number {
  let total = 0;
  for (const m of text.matchAll(/(\d+)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?)/gi)) {
    const n = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    total += unit.startsWith("d") ? n * 86_400_000 : unit.startsWith("h") ? n * 3_600_000 : n * 60_000;
  }
  return total;
}

/**
 * Reset time (epoch ms) from a limit message, or null if the text has none. Times without a date are the
 * next occurrence after `now`; dates without a year are the nearest one not in the past. The zone in
 * parentheses wins over `defaultTimeZone`.
 */
export function parseResetTime(text: string, now: number, defaultTimeZone: string = localTimeZone()): number | null {
  const legacy = LEGACY_EPOCH.exec(text);
  if (legacy?.[1]) {
    const n = Number(legacy[1]);
    return legacy[1].length === 10 ? n * 1000 : n;
  }
  const relative = RESET_IN.exec(text);
  if (relative?.[1]) {
    const ms = durationMs(relative[1]);
    return ms > 0 ? now + ms : null;
  }
  const m = RESET_AT.exec(text);
  if (!m) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = m;
  let hour = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const pm = meridiem.toLowerCase().startsWith("p");
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (!minuteText) {
    // A bare number ("resets 6") is too ambiguous to schedule a resume on.
    return null;
  }
  if (hour > 23 || minute > 59) return null;
  const zone = validTimeZone(zoneText?.trim()) ?? validTimeZone(defaultTimeZone) ?? "UTC";
  const today = wallClock(now, zone);

  if (monthName !== undefined && dayText !== undefined) {
    const month = MONTHS[monthName.toLowerCase().slice(0, 3)];
    const day = Number(dayText);
    if (!month || day < 1 || day > 31) return null;
    let candidate = zonedTimeToEpoch({ year: today.year, month, day, hour, minute }, zone);
    // "resets Jan 2" seen in late December means next year.
    if (candidate < now - 86_400_000) candidate = zonedTimeToEpoch({ year: today.year + 1, month, day, hour, minute }, zone);
    return candidate;
  }

  let candidate = zonedTimeToEpoch({ ...today, hour, minute }, zone);
  if (candidate <= now) candidate = zonedTimeToEpoch(addDays({ ...today, hour, minute }, 1), zone);
  return candidate;
}
