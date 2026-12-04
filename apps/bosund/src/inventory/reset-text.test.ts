import { expect, test } from "bun:test";
import { parseResetTime, zonedTimeToEpoch } from "./reset-text.ts";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
// 2026-11-25 10:00 in Tokyo (UTC+9).
const MORNING_TOKYO = Date.parse("2026-11-25T01:00:00Z");

test("Claude text: 'resets 6pm (Asia/Tokyo)' is today at 18:00 Tokyo when that is still ahead", () => {
  const text = "You've hit your limit · resets 6pm (Asia/Tokyo)";
  expect(iso(parseResetTime(text, MORNING_TOKYO, "UTC"))).toBe("2026-11-25T09:00:00.000Z");
});

test("a time already past today rolls to tomorrow", () => {
  const evening = Date.parse("2026-11-25T10:00:00Z"); // 19:00 Tokyo
  expect(iso(parseResetTime("resets 6pm (Asia/Tokyo)", evening))).toBe("2026-11-26T09:00:00.000Z");
  // Exactly at the reset minute is not "ahead".
  expect(iso(parseResetTime("resets 6pm (Asia/Tokyo)", Date.parse("2026-11-25T09:00:00Z")))).toBe("2026-11-26T09:00:00.000Z");
});

test("minutes, 12am/12pm and a space before the meridiem", () => {
  expect(iso(parseResetTime("resets 6:30pm (Asia/Tokyo)", MORNING_TOKYO))).toBe("2026-11-25T09:30:00.000Z");
  expect(iso(parseResetTime("resets 12pm (Asia/Tokyo)", MORNING_TOKYO))).toBe("2026-11-25T03:00:00.000Z");
  expect(iso(parseResetTime("resets 12am (Asia/Tokyo)", MORNING_TOKYO))).toBe("2026-11-25T15:00:00.000Z");
  expect(iso(parseResetTime("resets 6 PM (Asia/Tokyo)", MORNING_TOKYO))).toBe("2026-11-25T09:00:00.000Z");
  expect(iso(parseResetTime("resets 18:00 (Asia/Tokyo)", MORNING_TOKYO))).toBe("2026-11-25T09:00:00.000Z");
});

test("'resets Nov 27, 9am' with and without a zone", () => {
  expect(iso(parseResetTime("You've hit your weekly limit · resets Nov 27, 9am (Asia/Tokyo)", MORNING_TOKYO))).toBe(
    "2026-11-27T00:00:00.000Z",
  );
  expect(iso(parseResetTime("resets Nov 27, 9am (America/New_York)", MORNING_TOKYO))).toBe("2026-11-27T14:00:00.000Z");
  expect(iso(parseResetTime("resets November 27 at 9:15am", MORNING_TOKYO, "Europe/London"))).toBe("2026-11-27T09:15:00.000Z");
});

test("a date early next year seen in December resolves to next year", () => {
  const december = Date.parse("2026-12-30T12:00:00Z");
  expect(iso(parseResetTime("resets Jan 2, 9am (UTC)", december))).toBe("2027-01-02T09:00:00.000Z");
});

test("without a zone in the text, the default zone is used; an invalid zone falls back to it", () => {
  expect(iso(parseResetTime("resets 6pm", MORNING_TOKYO, "Asia/Tokyo"))).toBe("2026-11-25T09:00:00.000Z");
  expect(iso(parseResetTime("resets 6pm (Mars/Olympus)", MORNING_TOKYO, "Asia/Tokyo"))).toBe("2026-11-25T09:00:00.000Z");
});

test("daylight saving: New York wall clock maps to the right UTC instant on both sides of the change", () => {
  // 2026-11-01 is the US fall-back day.
  expect(iso(zonedTimeToEpoch({ year: 2026, month: 10, day: 31, hour: 9, minute: 0 }, "America/New_York"))).toBe("2026-10-31T13:00:00.000Z");
  expect(iso(zonedTimeToEpoch({ year: 2026, month: 11, day: 2, hour: 9, minute: 0 }, "America/New_York"))).toBe("2026-11-02T14:00:00.000Z");
  const beforeChange = Date.parse("2026-10-31T20:00:00Z");
  expect(iso(parseResetTime("resets Nov 2, 9am (America/New_York)", beforeChange))).toBe("2026-11-02T14:00:00.000Z");
});

test("legacy and relative forms", () => {
  expect(parseResetTime("Claude AI usage limit reached|1795580000", MORNING_TOKYO)).toBe(1_795_580_000_000);
  expect(parseResetTime("resets in 2h 30m", MORNING_TOKYO)).toBe(MORNING_TOKYO + 9_000_000);
});

test("text without a usable reset time gives null", () => {
  expect(parseResetTime("You've hit your limit", MORNING_TOKYO)).toBeNull();
  expect(parseResetTime("resets 6", MORNING_TOKYO)).toBeNull();
  expect(parseResetTime("resets 13pm", MORNING_TOKYO)).toBeNull();
  expect(parseResetTime("resets Foo 27, 9am", MORNING_TOKYO)).toBeNull();
});
