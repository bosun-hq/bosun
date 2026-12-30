import { afterEach, expect, it, vi } from "vitest";
import { glideToEnd } from "./glide.ts";

afterEach(() => vi.unstubAllGlobals());

/** Runs a glide by hand, one frame of 16 ms after another. */
function start(at: { top: number; height: number; view: number }) {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const el = { get scrollTop() { return at.top; }, set scrollTop(top: number) { at.top = Math.min(Math.max(0, top), at.height - at.view); },
    get scrollHeight() { return at.height; }, get clientHeight() { return at.view; } } as unknown as HTMLElement;
  const onEnd = vi.fn();
  glideToEnd(el, onEnd);
  let now = 0;
  return { onEnd, step: () => { frames.shift()?.(now += 16); return at.top; } };
}

it("never moves back when the input shrinks and the sent message comes in after the start", () => {
  // The input was high, so little of the page was in view. It shrinks at once, and the message comes two frames later.
  const at = { top: 762, height: 1834, view: 490 };
  const { step, onEnd } = start(at);
  at.view = 740;
  const tops = [762, step(), step()];
  at.height = 2777;
  for (let i = 0; i < 40; i++) tops.push(step());
  const moves = tops.slice(1).map((top, i) => top - tops[i]!);
  expect(Math.min(...moves)).toBeGreaterThanOrEqual(0);
  // The new part is glided over too, instead of being jumped over in one frame.
  expect(Math.max(...moves)).toBeLessThan(400);
  expect(tops.at(-1)).toBe(2777 - 740);
  expect(onEnd).toHaveBeenCalledTimes(1);
});
