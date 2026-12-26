import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { BosunDataSource, WorkTaskRequest } from "@bosun/client-core";
import { TaskRequestRow } from "./components/TaskRequestRow.tsx";

afterEach(cleanup);

it("approves a command from the list only when all of it stands on one line", () => {
  const show = (command: string) => {
    const item = { kind: "approval", id: "a", type: "command", command, commandComplete: true, state: "pending" };
    const source = { connection: () => "connected", thread: () => ({ items: [item] }) } as unknown as BosunDataSource;
    const request = { id: "r", kind: "approval", title: "运行命令", target: { type: "thread", threadId: "t", itemId: "a" } } as unknown as WorkTaskRequest;
    render(<TaskRequestRow request={request} source={source} onOpenTarget={vi.fn()} />);
  };
  show("bun test\n");
  expect(screen.getByTestId("task-request-approve:r")).toBeInTheDocument();
  cleanup();
  show("bun test\nrm -rf build");
  expect(screen.queryByTestId("task-request-approve:r")).toBeNull();
  expect(screen.getAllByRole("button").length).toBeGreaterThan(0);
});
