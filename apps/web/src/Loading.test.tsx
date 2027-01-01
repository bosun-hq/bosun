import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BosunDataSource } from "@bosun/client-core";
import { AbsentThread, SkeletonRows } from "./components/Loading.tsx";
import { MISSING_THREAD_MS } from "./state/default-thread.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const sourceOf = (connection: string, deleted = false) =>
  ({ connection: () => connection, thread: () => undefined, isThreadDeleted: () => deleted }) as unknown as BosunDataSource;
const show = (source: BosunDataSource) => render(<AbsentThread source={source} threadId="t" desktop />);
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it("waits for a thread that is on its way before it says that there is none", () => {
  show(sourceOf("connected"));
  expect(screen.queryByText("未找到对应对话线程。")).toBeNull();
  expect(screen.queryByTestId("thread-loading")).toBeNull();
  pass(300);
  expect(screen.getByTestId("thread-loading")).toHaveTextContent("正在读取线程…");
  pass(MISSING_THREAD_MS);
  expect(screen.queryByTestId("thread-loading")).toBeNull();
  expect(screen.getByText("未找到对应对话线程。")).toBeInTheDocument();
});

it("keeps waiting while it connects, and not for a deleted thread or offline", () => {
  const { unmount } = show(sourceOf("connecting"));
  pass(MISSING_THREAD_MS * 2);
  expect(screen.getByTestId("thread-loading")).toBeInTheDocument();
  unmount();
  const deleted = show(sourceOf("connected", true));
  expect(screen.getByText("这个会话已被永久删除。")).toBeInTheDocument();
  deleted.unmount();
  show(sourceOf("offline"));
  expect(screen.getByText("未找到对应对话线程。")).toBeInTheDocument();
});

it("shows the words of a list once the wait is long", () => {
  const { rerender } = render(<SkeletonRows testId="rows" label="正在读取" />);
  expect(screen.getByText("正在读取")).toHaveClass("sr-only");
  rerender(<SkeletonRows testId="rows" label="仍在读取" slow />);
  expect(screen.getByText("仍在读取")).not.toHaveClass("sr-only");
});
