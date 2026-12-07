// The line that says a running turn has shown nothing new for a while (apps/client/src/data/quiet-run.ts): when it appears, what it
// says as the minutes pass, and which times count as the last progress.
import { describe, expect, test } from "bun:test";
import { lastProgressAt, QUIET_RUN_MS, quietMinutes, quietRunText } from "../../apps/client/src/data/quiet-run";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 7, 10, 0);

describe("lastProgressAt", () => {
  test("takes the latest real time", () => {
    expect(lastProgressAt([NOW - 9 * MIN, NOW - 2 * MIN, NOW - 7 * MIN], NOW)).toBe(NOW - 2 * MIN);
  });

  test("skips missing and impossible times, and is null with none left", () => {
    expect(lastProgressAt([undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, NOW - 6 * MIN], NOW)).toBe(NOW - 6 * MIN);
    expect(lastProgressAt([undefined, null, 0], NOW)).toBeNull();
    expect(lastProgressAt([], NOW)).toBeNull();
  });

  test("a time ahead of the clock counts as now, never as later", () => {
    expect(lastProgressAt([NOW - 8 * MIN, NOW + 3 * MIN], NOW)).toBe(NOW);
  });
});

describe("quietMinutes", () => {
  test("nothing before the threshold, whole minutes from it on", () => {
    expect(QUIET_RUN_MS).toBe(5 * MIN);
    expect(quietMinutes(NOW, NOW)).toBeNull();
    expect(quietMinutes(NOW - 5 * MIN + 1, NOW)).toBeNull();
    expect(quietMinutes(NOW - 5 * MIN, NOW)).toBe(5);
    expect(quietMinutes(NOW - 5 * MIN - 59_999, NOW)).toBe(5);
    expect(quietMinutes(NOW - 6 * MIN, NOW)).toBe(6);
  });

  test("no start means no line", () => {
    expect(quietMinutes(null, NOW)).toBeNull();
    expect(quietMinutes(undefined, NOW)).toBeNull();
    expect(quietMinutes(Number.NaN, NOW)).toBeNull();
  });

  test("a clock read after sleep counts the whole time at once", () => {
    // The last progress was before the machine slept for two hours; the first read after waking says so.
    expect(quietMinutes(NOW - 2 * 60 * MIN - 3 * MIN, NOW)).toBe(123);
  });

  test("a clock that stepped back is not quiet", () => {
    expect(quietMinutes(NOW + MIN, NOW)).toBeNull();
  });
});

describe("quietRunText", () => {
  test("states the fact and the length, per minute", () => {
    expect(quietRunText(NOW - 4 * MIN, NOW)).toBe("");
    expect(quietRunText(NOW - 5 * MIN, NOW)).toBe("已 5 分钟没有新的输出");
    expect(quietRunText(NOW - 12 * MIN - 30_000, NOW)).toBe("已 12 分钟没有新的输出");
    expect(quietRunText(NOW - 59 * MIN, NOW)).toBe("已 59 分钟没有新的输出");
  });

  test("hours read as hours", () => {
    expect(quietRunText(NOW - 60 * MIN, NOW)).toBe("已 1 小时没有新的输出");
    expect(quietRunText(NOW - 72 * MIN, NOW)).toBe("已 1 小时 12 分钟没有新的输出");
    expect(quietRunText(NOW - 180 * MIN, NOW)).toBe("已 3 小时没有新的输出");
  });

  test("empty without a start, so the line draws nothing", () => {
    expect(quietRunText(null, NOW)).toBe("");
  });
});
