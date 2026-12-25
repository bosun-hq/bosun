import { afterEach, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { usePopoverPlacement } from "./components/usePopoverPlacement.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const place = (top: number) => {
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  const button = document.createElement("button");
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ top, bottom: top + 32 } as DOMRect);
  const anchor = { current: button };
  return renderHook(() => usePopoverPlacement(anchor, true, 440)).result.current;
};

it("keeps a popover inside the window", () => {
  expect(place(800)).toEqual({ below: false, maxHeight: 784 });
  // The composer of a new thread is in the upper half of the page.
  expect(place(300)).toEqual({ below: true, maxHeight: 552 });
  // Neither side has room for all of it.
  expect(place(430)).toEqual({ below: true, maxHeight: 422 });
  expect(place(438)).toEqual({ below: false, maxHeight: 422 });
});
