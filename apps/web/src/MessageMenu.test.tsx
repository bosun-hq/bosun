import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { AssistantMessage, UserMessage } from "./components/Messages.tsx";

const written = vi.fn(async (_text: string) => {});
beforeEach(() => { vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText: written } as never); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); written.mockClear(); document.getSelection()?.removeAllRanges(); });

const labels = (menu: HTMLElement, role = "menuitem") => within(menu).getAllByRole(role).map(row => row.textContent);
const user = { kind: "user", id: "u1", ts: Date.now(), md: "先跑测试" } as never;
const answer = (md: string) => ({ kind: "assistant", id: "a1", ts: Date.now(), md }) as never;

it("offers everything a message can do at the pointer", async () => {
  const quote = vi.fn(), fork = vi.fn();
  render(<UserMessage item={user} last={false} onQuote={quote} onFork={fork} />);
  const open = () => { fireEvent.contextMenu(screen.getByTestId("msg-body:u1"), { clientX: 40, clientY: 40 }); return screen.getByTestId("msg-menu:u1"); };
  expect(labels(open())).toEqual(["复制整条消息", "引用到输入框", "从这里分叉", "从这里重新开始"]);
  fireEvent.click(screen.getByTestId("msg-copy"));
  expect(written).toHaveBeenCalledWith("先跑测试");
  await waitFor(() => expect(screen.queryByTestId("msg-menu:u1")).not.toBeInTheDocument());
  open();
  fireEvent.click(screen.getByTestId("msg-quote"));
  expect(quote).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByTestId("msg-menu:u1")).not.toBeInTheDocument());
  open();
  fireEvent.click(screen.getByTestId("msg-menu-restart"));
  expect(fork).toHaveBeenCalledWith("u1", true);
});

it("adds what a link and a table cell offer", () => {
  render(<AssistantMessage item={answer("看[文档](https://example.com/a)。\n\n| 名称 | 数量 |\n|---|---:|\n| 甲 | 12 |")} live={false} footer open={false} last={false} />);
  fireEvent.contextMenu(screen.getByRole("link", { name: "文档" }));
  expect(labels(screen.getByTestId("msg-menu:a1"))).toEqual(["打开链接", "复制链接", "复制文本", "复制整条消息"]);
  fireEvent.click(screen.getByTestId("link-copy"));
  expect(written).toHaveBeenLastCalledWith("https://example.com/a");
  fireEvent.contextMenu(screen.getByText("12"));
  fireEvent.click(screen.getAllByTestId("table-copy").at(-1)!);
  expect(written).toHaveBeenLastCalledWith("名称,数量\n甲,12");
});

it("quotes the selected text", () => {
  const quote = vi.fn();
  render(<UserMessage item={user} last={false} onQuote={quote} />);
  const text = screen.getByText("先跑测试");
  act(() => document.getSelection()!.selectAllChildren(text));
  fireEvent.contextMenu(text);
  fireEvent.click(screen.getByTestId("msg-quote-selection"));
  expect(quote).toHaveBeenCalledWith(expect.objectContaining({ id: "text:u1:4:先跑测试" }));
});

it("only copies while the reply is being written", () => {
  render(<AssistantMessage item={answer("正在写")} live footer open last onQuote={vi.fn()} onFork={vi.fn()} />);
  fireEvent.contextMenu(screen.getByTestId("assistant-streaming:a1"));
  expect(labels(screen.getByTestId("msg-menu:a1"))).toEqual(["复制整条消息"]);
});

it("opens a sheet on the phone after a long press, not after a scroll", () => {
  vi.useFakeTimers();
  render(<UserMessage item={user} last={false} phone onQuote={vi.fn()} />);
  const message = screen.getByTestId("msg-body:u1");
  fireEvent.pointerDown(message, { pointerType: "touch", clientX: 10, clientY: 10 });
  fireEvent.pointerMove(message, { pointerType: "touch", clientX: 10, clientY: 60 });
  act(() => { vi.advanceTimersByTime(800); });
  expect(screen.queryByTestId("message-actions-sheet")).not.toBeInTheDocument();
  fireEvent.pointerDown(message, { pointerType: "touch", clientX: 10, clientY: 10 });
  act(() => { vi.advanceTimersByTime(600); });
  const sheet = screen.getByTestId("message-actions-sheet");
  expect(within(sheet).getByText("复制")).toBeInTheDocument();
  expect(within(sheet).getByText("选择文字")).toBeInTheDocument();
  expect(within(sheet).getByText("引用到输入框")).toBeInTheDocument();
});

it("opens the thread's menu from the phone list and does not open the thread", () => {
  window.innerWidth = 390;
  window.dispatchEvent(new Event("resize"));
  render(<App initialSource={new DemoDataSource()} />);
  const row = screen.getAllByTestId("thread-row:thr_web_push")[0]!;
  vi.useFakeTimers();
  fireEvent.pointerDown(row, { pointerType: "touch", clientX: 10, clientY: 10 });
  act(() => { vi.advanceTimersByTime(600); });
  fireEvent.click(row);
  const sheet = screen.getByTestId("thread-actions-sheet");
  expect(within(sheet).getByTestId("thread-rename-btn")).toBeInTheDocument();
  expect(within(sheet).getByTestId("thread-copy-title-btn")).toBeInTheDocument();
  expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument();
});

it("stays open with the selection while the thread scrolls by itself, and goes when the user scrolls", async () => {
  render(<UserMessage item={user} last={false} onQuote={vi.fn()} />);
  const text = screen.getByText("先跑测试");
  act(() => document.getSelection()!.selectAllChildren(text));
  // WebKit drops the selection when the menu takes the focus, and again when the button is released.
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) { focus.call(this, options); document.getSelection()!.removeAllRanges(); });
  fireEvent.contextMenu(text, { clientX: 40, clientY: 40, buttons: 2 });
  expect(document.getSelection()!.toString()).toBe("先跑测试");
  document.getSelection()!.removeAllRanges();
  fireEvent.mouseUp(text, { button: 2 });
  await waitFor(() => expect(document.getSelection()!.toString()).toBe("先跑测试"));
  fireEvent.scroll(document.body);
  await act(() => new Promise(done => setTimeout(done, 200)));
  expect(screen.getByTestId("msg-menu:u1")).toBeInTheDocument();
  expect(screen.getByTestId("quote-selection")).toBeInTheDocument();
  fireEvent.wheel(document.body);
  await waitFor(() => expect(screen.queryByTestId("msg-menu:u1")).not.toBeInTheDocument());
});

it.each([0, 2])("does not bring the selection back when a press elsewhere closes it (buttons %i)", async buttons => {
  render(<UserMessage item={user} last={false} onQuote={vi.fn()} />);
  const text = screen.getByText("先跑测试");
  act(() => document.getSelection()!.selectAllChildren(text));
  fireEvent.contextMenu(text, { clientX: 40, clientY: 40, buttons });
  fireEvent.pointerDown(document.body);
  act(() => document.getSelection()!.removeAllRanges());
  fireEvent.mouseUp(document.body);
  await waitFor(() => expect(screen.queryByTestId("msg-menu:u1")).not.toBeInTheDocument());
  expect(document.getSelection()!.toString()).toBe("");
});
