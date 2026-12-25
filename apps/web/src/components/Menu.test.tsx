import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MoreMenu, useContextMenu, type MenuItems } from "./Menu.tsx";

afterEach(() => { vi.useRealTimers(); });

const key = (name: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key: name });
const gone = () => waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

it("moves with the arrow keys, opens an entry's own entries, and gives the focus back", async () => {
  const copy = vi.fn();
  render(<MoreMenu testId="more" label="更多操作" items={[
    false, "rule", { id: "pin", label: "置顶" }, "rule", null, "rule",
    { id: "copy", label: "复制", items: [{ id: "copy-title", label: "复制标题", onSelect: copy }] }, "rule",
  ]} />);
  fireEvent.click(screen.getByTestId("more"));
  expect(screen.getAllByRole("separator")).toHaveLength(1);
  key("ArrowDown");
  expect(screen.getByTestId("pin")).toHaveFocus();
  key("ArrowUp");
  expect(screen.getByTestId("copy")).toHaveFocus();
  key("ArrowRight");
  expect(screen.getByTestId("copy")).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(screen.getByTestId("copy-title"));
  expect(copy).toHaveBeenCalledTimes(1);
  await gone();
  expect(screen.getByTestId("more")).toHaveFocus();
  fireEvent.click(screen.getByTestId("more"));
  key("Escape");
  await gone();
});

it("waits in the menu for an entry that takes time, and says when it did not work", async () => {
  let fail!: (reason: Error) => void;
  const archive = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  render(<MoreMenu testId="more" label="更多操作" items={[{ id: "archive", label: "归档", onSelect: archive }, { id: "other", label: "重命名" }]} />);
  fireEvent.click(screen.getByTestId("more"));
  fireEvent.click(screen.getByTestId("archive"));
  expect(screen.getByTestId("archive")).toHaveAttribute("aria-busy", "true");
  expect(screen.getByTestId("other")).toBeDisabled();
  await act(async () => fail(new Error("机器不在线")));
  expect(screen.getByRole("alert")).toHaveTextContent("机器不在线");
  archive.mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByTestId("archive"));
  await gone();
});

function Row({ items, onOpen }: { items: MenuItems; onOpen: () => void }) {
  const { on, menu } = useContextMenu({ label: "线程", items: () => items });
  return <><button type="button" data-testid="row" {...on} onClick={onOpen}>线程</button>{menu}</>;
}

it("opens on a right-click and on a long press, which does not press the row", async () => {
  const open = vi.fn();
  render(<Row items={[{ id: "pin", label: "置顶" }]} onOpen={open} />);
  const row = screen.getByTestId("row");
  fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
  expect(screen.getByTestId("pin")).toBeInTheDocument();
  fireEvent.pointerDown(document.body);
  await gone();

  vi.useFakeTimers();
  fireEvent.pointerDown(row, { pointerType: "touch", clientX: 5, clientY: 5 });
  fireEvent.pointerMove(row, { pointerType: "touch", clientX: 5, clientY: 40 });
  act(() => { vi.advanceTimersByTime(600); });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.pointerDown(row, { pointerType: "touch", clientX: 5, clientY: 5 });
  act(() => { vi.advanceTimersByTime(600); });
  expect(screen.getByRole("menu")).toBeInTheDocument();
  fireEvent.pointerUp(row);
  fireEvent.click(row);
  expect(open).not.toHaveBeenCalled();
});
