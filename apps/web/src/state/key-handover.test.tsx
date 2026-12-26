import { AccountHttpError } from "@bosun/client-core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useKeyHandover } from "./key-handover";

afterEach(() => { vi.useRealTimers(); });

test("a sign-in that the service refuses for now says so, and tries again after five minutes", async () => {
  vi.useFakeTimers();
  const join = vi.fn().mockRejectedValueOnce(new AccountHttpError("rate_limit", "too many tries", 429)).mockResolvedValue(undefined);
  const { result } = renderHook(() => useKeyHandover("acc_1", { online: async () => true, join }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(result.current.state).toBe("limited");
  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  expect(join).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(join).toHaveBeenCalledTimes(2);
});
