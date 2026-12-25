import { expect, test } from "bun:test";
import { readRunContext, readRunUsage, threadUsage, withRunUsage } from "./index.ts";

const record = (item: string, ts: number, data: Record<string, unknown>) => ({ item, ts, data });

test("a thread's usage adds up its runs and counts a rewritten record once", () => {
  const read = [
    record("use_1", 1, { input: 100, cachedInput: 40, output: 10, costUsd: 0.02 }),
    record("use_2", 2, { input: 200, output: 5 }),
    record("use_1", 1, { input: 120, cachedInput: 40, output: 12, costUsd: 0.03 }),
  ].map(body => readRunUsage(body)!);
  const runs = read.reduce(withRunUsage, []);
  expect(threadUsage(runs)).toEqual({
    last: { id: "use_2", ts: 2, input: 200, cachedInput: 0, output: 5 },
    total: { input: 320, cachedInput: 40, output: 17, costUsd: 0.03 },
  } as never);
  expect(threadUsage([])).toBeNull();
});

test("a record without numbers says nothing", () => {
  expect(readRunUsage(record("use_1", 1, { model: "x" }))).toBeNull();
  expect(readRunContext({ data: { context: { used: 10, size: 0 } } })).toBeNull();
  expect(readRunContext({ data: { context: { used: 10, size: 200 } } })).toEqual({ used: 10, size: 200 });
});
