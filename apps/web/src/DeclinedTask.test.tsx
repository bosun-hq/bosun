import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DemoDataSource, type SubtaskItem } from "@bosun/client-core";
import { TaskLine } from "./components/TaskLine.tsx";
import { TaskRow, useWorkTasks } from "./components/TaskRow.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const SUMMARY = "这个任务被拒绝了，没有运行。";
const source = new DemoDataSource();
const failed = source.subtasks().find(s => s.id === "sub_failed_demo")!;
const { errorDetail: _, canRetry: __, ...rest } = failed;
const declined: SubtaskItem = { ...rest, state: "declined", currentAction: SUMMARY, summary: SUMMARY };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Both() {
  const task = useWorkTasks(source).find(t => t.id === declined.id)!;
  const shared = { task, source, onOpenTarget: vi.fn(), onOpenThread: vi.fn() };
  return <><TaskRow {...shared} /><TaskLine {...shared} /></>;
}

it("shows a declined task as declined, without a check and without a retry", () => {
  vi.spyOn(source, "subtasks").mockReturnValue([declined]);
  render(<Both />);
  for (const row of screen.getAllByTestId(`task-row:${declined.id}`)) {
    expect(within(row).getByTestId(`task-status:${declined.id}`)).toHaveTextContent("已拒绝");
    const icon = within(row).getByRole("img", { name: "没有完成" });
    expect(icon.querySelector(".bosun-task-icon__check")).toBeNull();
    expect(within(row).queryByText(/重试/)).toBeNull();
  }
  expect(screen.getByTestId(`task-latest:${declined.id}`)).toHaveTextContent(SUMMARY);
});

it("shows the result message of a declined task in Chinese", () => {
  const snapshot = structuredClone(source.thread(declined.parentThreadId)!);
  const result = (taskId: string, md: string) => ({ kind: "user" as const, id: `itm_task_result_${taskId}.a1`, md, ts: 1, subtaskResult: { taskId, failed: true } });
  snapshot.items = [declined, result(declined.id, "The user declined the task."), result("tsk_other", "Tests fail."), result("tsk_start", "Claude Code could not start (bad_config)")];
  vi.spyOn(source, "thread").mockReturnValue(snapshot);
  const { container } = render(
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={declined.parentThreadId} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>,
  );
  const [first, second, third] = [...container.querySelectorAll('[data-testid^="task-result:"]')];
  expect(first).toHaveTextContent(SUMMARY);
  expect(first).not.toHaveTextContent("The user declined");
  expect(second).toHaveTextContent("Tests fail.");
  expect(third).toHaveTextContent("没能启动");
  expect(third).not.toHaveTextContent("bad_config");
  fireEvent.click(within(third as HTMLElement).getByRole("button", { name: "展开结果" }));
  fireEvent.click(within(third as HTMLElement).getByRole("button", { name: "详情" }));
  expect(third).toHaveTextContent("Claude Code could not start (bad_config)");
});
