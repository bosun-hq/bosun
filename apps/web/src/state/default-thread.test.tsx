import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BosunDataSource } from "@bosun/client-core";
import { FIRST_SYNC_WAIT_MS, useDefaultThread } from "./default-thread.ts";

afterEach(() => vi.useRealTimers());

const setup = () => {
  const at = { threads: [] as { id: string; archived?: boolean; parentThreadId?: string }[], loading: true };
  const source = { connection: () => "connected", threads: () => at.threads, threadsLoading: () => at.loading } as unknown as BosunDataSource;
  return { at, source };
};

it("opens one thread when the first sync is done, and stays with it", () => {
  const { at, source } = setup();
  const { result, rerender } = renderHook(() => useDefaultThread(source));
  expect(result.current).toEqual({ id: null, waiting: true });
  for (const id of ["old", "newer", "newest"]) {
    at.threads = [{ id }, ...at.threads];
    rerender();
    expect(result.current).toEqual({ id: null, waiting: true });
  }
  at.loading = false;
  rerender();
  expect(result.current.id).toBe("newest");

  // Another thread is active now, and a new one loads.
  at.threads = [{ id: "later" }, { id: "old" }, { id: "newest" }];
  at.loading = true;
  rerender();
  expect(result.current).toEqual({ id: "newest", waiting: false });
  at.threads = [{ id: "later" }, { id: "newest", archived: true }];
  rerender();
  expect(result.current.id).toBe("later");
});

it("does not wait for long, and not again in an account that was empty", () => {
  vi.useFakeTimers();
  const { at, source } = setup();
  at.threads = [{ id: "a" }];
  const { result, rerender } = renderHook(() => useDefaultThread(source));
  act(() => vi.advanceTimersByTime(FIRST_SYNC_WAIT_MS));
  expect(result.current).toEqual({ id: "a", waiting: false });

  const empty = setup();
  empty.at.loading = false;
  const none = renderHook(() => useDefaultThread(empty.source));
  expect(none.result.current).toEqual({ id: null, waiting: false });
  empty.at.loading = true;
  none.rerender();
  expect(none.result.current.waiting).toBe(false);
  rerender();
});
