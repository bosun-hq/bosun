import { afterEach, expect, it, vi } from "vitest";
import type { DeviceRemovalOutcome } from "@bosun/client-core";
import { NOT_CONFIRMED, runRemoval, type RemovalState } from "./removal.ts";

afterEach(() => { vi.useRealTimers(); });

function press(remove: () => Promise<DeviceRemovalOutcome>) {
  const row: { state?: RemovalState } = {};
  const done = runRemoval({ remove, set: state => { row.state = state; }, current: () => row.state, waitMs: 1_000 });
  return { row, done };
}

it("stops saying that it removes when no answer comes, and a late refusal still says why", async () => {
  vi.useFakeTimers();
  let answer!: (outcome: DeviceRemovalOutcome) => void;
  const { row, done } = press(() => new Promise(resolve => { answer = resolve; }));
  expect(row.state).toEqual({ state: "pending" });
  vi.advanceTimersByTime(1_000);
  expect(row.state).toEqual({ state: "failed", text: NOT_CONFIRMED, retry: true });
  answer({ kind: "refused", text: "移除未完成", retry: false });
  await done;
  expect(row.state).toEqual({ state: "failed", text: "移除未完成", retry: false });
});

it("leaves a second press alone when the first one ends late", async () => {
  vi.useFakeTimers();
  let answer!: (outcome: DeviceRemovalOutcome) => void;
  const { row, done } = press(() => new Promise(resolve => { answer = resolve; }));
  const second: RemovalState = { state: "pending" };
  row.state = second;
  answer({ kind: "uncertain" });
  await done;
  vi.advanceTimersByTime(5_000);
  expect(row.state).toBe(second);
});
