import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { placeQuoteButton, QuoteSelection } from "./components/QuoteSelection.tsx";
import type { OnQuote } from "./components/Messages.tsx";

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const area = box(0, 100, 600, 700);
const size = { width: 80, height: 32 };

it("goes over the first selected line, and under the last one without room above", () => {
  expect(placeQuoteButton(box(200, 300, 300, 320), box(0, 340, 100, 360), area, size)).toEqual({ left: 210, top: 260 });
  expect(placeQuoteButton(box(200, 110, 300, 130), box(100, 150, 200, 170), area, size)).toEqual({ left: 110, top: 178 });
  // The touch screen's own menu is above.
  expect(placeQuoteButton(box(200, 300, 300, 320), box(100, 340, 200, 360), area, size, true)).toEqual({ left: 110, top: 368 });
});

it("stays inside the thread, and goes away with a selection that is scrolled out of it", () => {
  expect(placeQuoteButton(box(0, 300, 20, 320), box(0, 300, 20, 320), area, size)?.left).toBe(8);
  expect(placeQuoteButton(box(580, 300, 600, 320), box(580, 300, 600, 320), area, size)?.left).toBe(512);
  expect(placeQuoteButton(box(0, -500, 600, -480), box(0, 900, 600, 920), area, size)?.top).toBe(108);
  expect(placeQuoteButton(box(0, 20, 100, 40), box(0, 60, 100, 80), area, size)).toBeNull();
  expect(placeQuoteButton(box(0, 720, 100, 740), box(0, 720, 100, 740), area, size)).toBeNull();
});

function Message({ onQuote }: { onQuote: OnQuote }) {
  const text = useRef<HTMLDivElement>(null);
  return <><div ref={text} data-testid="text">第二次部署的步骤也已完成</div><p data-testid="other">别的文字</p><QuoteSelection itemId="m1" within={text} onQuote={onQuote} /></>;
}

beforeEach(() => {
  vi.useFakeTimers();
  Range.prototype.getClientRects = () => [new DOMRect(100, 200, 80, 20)] as unknown as DOMRectList;
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  delete (Range.prototype as Partial<Range>).getClientRects;
});

const select = (testId: string) => act(() => {
  const node = screen.getByTestId(testId).firstChild!;
  document.getSelection()!.setBaseAndExtent(node, 0, node, 4);
  document.dispatchEvent(new Event("selectionchange"));
});
const offer = () => screen.queryByTestId("quote-selection");

it("appears when the mouse is let go, and quotes the selected text", () => {
  const onQuote = vi.fn();
  render(<Message onQuote={onQuote} />);
  fireEvent.pointerDown(screen.getByTestId("text"), { button: 0 });
  select("text");
  expect(offer()).toBeNull();
  fireEvent.pointerUp(document.body);
  act(() => { vi.runAllTimers(); });
  expect(offer()).toHaveTextContent("引用");

  // The press on the button keeps the selection.
  fireEvent.pointerDown(offer()!, { button: 0 });
  expect(fireEvent.mouseDown(offer()!)).toBe(false);
  fireEvent.click(offer()!);
  expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "text:m1:4:第二次部" }));
  expect(offer()).toBeNull();
});

it("is not offered for text outside of the message", () => {
  render(<Message onQuote={vi.fn()} />);
  select("text");
  expect(offer()).not.toBeNull();
  select("other");
  expect(offer()).toBeNull();
});
