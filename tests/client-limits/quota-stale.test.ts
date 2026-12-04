// The composer strip's observation wording (#302): nothing while a reading is fresh, the usual line once it is old or
// undated. The module has no UI imports; apps/client is ignored by `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import { quotaStaleText } from "../../apps/client/src/data/status";

const MIN = 60_000;
const now = new Date(2026, 10, 27, 16, 40).getTime();

test("a reading inside the stale window draws no age, boundary included", () => {
  expect(quotaStaleText(now - 5 * MIN, now)).toBe("");
  expect(quotaStaleText(now - 30 * MIN, now)).toBe("");
});

test("one millisecond past the window says when it was read", () => {
  expect(quotaStaleText(now - 30 * MIN - 1, now)).toBe("更新于 16:09");
  expect(quotaStaleText(now - 31 * MIN, now)).toBe("更新于 16:09");
});

test("a time slightly ahead of the clock is fresh; a badly skewed one is not believed", () => {
  expect(quotaStaleText(now + MIN, now)).toBe("");
  expect(quotaStaleText(now + 5 * MIN, now)).toBe("");
  expect(quotaStaleText(now + 5 * MIN + 1, now)).toBe("更新于 16:45");
});

test("an undated reading says its age is unknown", () => {
  expect(quotaStaleText(undefined, now)).toBe("更新时间未知");
  expect(quotaStaleText(null, now)).toBe("更新时间未知");
});

test("a reading from another day carries the date", () => {
  expect(quotaStaleText(new Date(2026, 10, 26, 9, 5).getTime(), now)).toBe("更新于 11月26日 09:05");
});
