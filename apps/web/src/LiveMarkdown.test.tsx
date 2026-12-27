import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveMarkdown, type FollowText } from "./components/LiveMarkdown.tsx";
import { arrive, advance, cutText, liveText, MOST_BEHIND_MS } from "./timeline/live-text.ts";

beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "Date"] }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("spreads a piece of text over the time until the next one, and is never far behind", () => {
  let state = liveText("", 0);
  let text = "";
  for (let now = 200; now <= 4_000; now += 200) {
    text += "字".repeat(24);
    state = arrive(state, text, now);
    const steps: number[] = [];
    for (let t = 0; t < 200; t += 20) {
      const before = state.shown;
      state = advance(state, 20);
      steps.push(state.shown - before);
    }
    // After the first pieces it moves at an even pace and does not stop in between.
    if (now > 1_000) expect(Math.min(...steps)).toBeGreaterThan(1);
    expect(Math.max(...steps)).toBeLessThan(8);
    expect(text.length - state.shown).toBeLessThan(24);
  }
  expect(advance(state, MOST_BEHIND_MS).shown).toBe(text.length);
});

it("cuts no character in half", () => {
  const text = "a👩‍💻é❤️b";
  for (let end = 0; end <= text.length; end++) {
    const cut = cutText(text, end);
    expect(["", "a", "a👩‍💻", "a👩‍💻é", "a👩‍💻é❤️", text]).toContain(cut);
  }
});

it("writes what arrives, from the thread and between its draws, without losing any of it", () => {
  let more: (text: string) => void = () => {};
  const follow: FollowText = onText => { more = onText; return () => {}; };
  const { container, rerender } = render(<LiveMarkdown markdown="开头" follow={follow} />);
  const shown = () => container.textContent;
  expect(shown()).toBe("开头");
  const text = `开头${"一二三四五".repeat(8)}`;
  act(() => more(text));
  pass(50);
  expect(shown()!.length).toBeGreaterThan(2);
  expect(shown()!.length).toBeLessThan(text.length);
  // An older text of the thread takes nothing back.
  rerender(<LiveMarkdown markdown="开头一二" follow={follow} />);
  pass(MOST_BEHIND_MS + 50);
  expect(shown()).toBe(text);
  // The machine corrects itself.
  act(() => more("另外的话"));
  pass(50);
  expect(shown()).toBe("另外的话");
});

it.each(["reduced motion", "a page in the background"])("shows text as it arrives with %s", how => {
  if (how === "reduced motion") vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  else vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const { container, rerender } = render(<LiveMarkdown markdown="开头" />);
  rerender(<LiveMarkdown markdown="开头，然后是很长的一句话。" />);
  expect(container).toHaveTextContent("开头，然后是很长的一句话。");
});
