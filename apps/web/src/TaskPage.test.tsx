import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";

beforeEach(() => vi.spyOn(window, "innerWidth", "get").mockReturnValue(1280));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const openTasks = (source = new DemoDataSource()) => {
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
  return source;
};

it("counts the tasks, opens the dialog that starts them, and switches to the map and back", () => {
  openTasks();
  expect(screen.getByTestId("task-board-lead")).toHaveTextContent(/^\d+ 个需要处理，(\d+ 个待验收，)?\d+ 个执行中，/);
  fireEvent.click(screen.getByTestId("task-view-map"));
  expect(screen.queryByTestId("task-board-lead")).toBeNull();
  fireEvent.click(screen.getByTestId("task-view-list"));
  fireEvent.click(screen.getByTestId("task-board-orchestrate"));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

it("shows which machine sent a task to which", () => {
  openTasks();
  expect(screen.getByTestId("task-route:itm_sub_offline_long")).toHaveTextContent("MacBook Pro → build-arm-02");
});

it("says that it is reading while the tasks are on their way", async () => {
  const source = new DemoDataSource();
  Object.assign(source, { threads: () => [], subtasks: () => [], attentionItems: () => [], incomingTasks: () => [], threadsLoading: () => true });
  openTasks(source);
  await waitFor(() => expect(screen.getByTestId("task-board-loading")).toBeInTheDocument());
});

it("asks before a task runs again, and no longer offers it once it changed", async () => {
  const source = openTasks();
  fireEvent.click(screen.getByTestId("task-retry:sub_failed_demo"));
  fireEvent.click(screen.getByTestId("subtask-retry-cancel"));
  expect(source.subtasks().find(s => s.id === "sub_failed_demo")?.state).toBe("failed");

  fireEvent.click(screen.getByTestId("task-retry:sub_failed_demo"));
  await source.retrySubtask!("sub_failed_demo");
  await waitFor(() => expect(screen.queryByTestId("subtask-retry-confirm")).toBeNull());
});
