import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { SharedTaskActions } from "./components/OrchestrationMapView.tsx";
import { SubtaskCard } from "./components/SubtaskCard.tsx";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const open = () => {
  window.innerWidth = 1240;
  window.innerHeight = 900;
  window.dispatchEvent(new Event("resize"));
  const source = new DemoDataSource();
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
  return { source, card: screen.getByTestId("subtask:itm_sub_1") };
};

it("shows what the subtask's own session asks and answers it there", async () => {
  const { source, card } = open();
  const approve = vi.spyOn(source, "approve");
  expect(within(card).getByTestId("subtask-state:itm_sub_1")).toHaveTextContent("等你批准");
  fireEvent.click(within(card).getByTestId("approve-once:itm_sw_ap_1"));
  await waitFor(() => expect(approve).toHaveBeenCalledWith("thr_sub_sw_verify", "itm_sw_ap_1", "approve_once", undefined));
  await waitFor(() => expect(within(card).queryByTestId("approve-once:itm_sw_ap_1")).not.toBeInTheDocument());
  expect(within(card).getByTestId("subtask-state:itm_sub_1")).toHaveTextContent("运行中");
});

it("points to the right panel instead of asking twice", () => {
  const { card } = open();
  fireEvent.click(within(card).getByTestId("task-open:itm_sub_1"));
  expect(within(card).getByTestId("task-open:itm_sub_1")).toHaveTextContent("正在右侧显示");
  expect(within(card).getByTestId("subtask-approvals-in-split:itm_sub_1")).toHaveTextContent("1 条等你处理");
  expect(screen.getAllByTestId("approve-once:itm_sw_ap_1")).toHaveLength(1);
});

it("sends the next message to the subtask that was chosen, and to the thread again after that", async () => {
  const { source, card } = open();
  const reply = vi.spyOn(source, "replyToSubtask").mockResolvedValue(undefined);
  fireEvent.click(within(card).getByTestId("task-reply:itm_sub_1"));
  expect(screen.getByTestId("reply-target")).toHaveTextContent("回复子任务");
  fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "先跑单元测试" } });
  fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
  await waitFor(() => expect(reply).toHaveBeenCalledWith("itm_sub_1", "先跑单元测试"));
  await waitFor(() => expect(screen.queryByTestId("reply-target")).not.toBeInTheDocument());
});

it("goes back to the main thread when the target is removed", () => {
  const { card } = open();
  fireEvent.click(within(card).getByTestId("task-reply:itm_sub_1"));
  fireEvent.click(screen.getByRole("button", { name: "改为回复主线程" }));
  expect(screen.queryByTestId("reply-target")).not.toBeInTheDocument();
});

it("keeps what was typed when the reply does not arrive", async () => {
  const { source, card } = open();
  vi.spyOn(source, "replyToSubtask").mockRejectedValue(new Error("执行机离线"));
  fireEvent.click(within(card).getByTestId("task-reply:itm_sub_1"));
  const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "先跑单元测试" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByText(/执行机离线/)).toBeInTheDocument();
  await waitFor(() => expect(input.value).toBe("先跑单元测试"));
});

it("shows what the subtask was told", () => {
  const { card } = open();
  fireEvent.click(within(card).getByTestId("task-context:itm_sub_1"));
  expect(card).toHaveTextContent("未携带父对话历史");
  expect(card).toHaveTextContent("多条推送时按 tag 折叠");
});

it("says why a failed subtask cannot be run again while its machine is offline", () => {
  const { source } = open();
  const task = source.subtasks().find(other => other.id === "sub_failed_demo")!;
  const card = (machineOnline: boolean) => (
    <SubtaskCard work={{ id: task.id, code: "T1", status: "ended", requests: [], pullRequests: [], attempts: [] } as never} task={{ ...task, machineOnline }} siblings={[]}
      source={source} onOpen={() => {}} onOpenTarget={() => {}} onOpenThread={() => {}} />
  );
  cleanup();
  const { rerender } = render(card(false));
  expect(screen.getByTestId("task-retry:sub_failed_demo")).toBeDisabled();
  expect(screen.getByTestId("task-retry-offline:sub_failed_demo")).toHaveTextContent(`${task.machine} 离线，它上线后才能重试。`);
  rerender(card(true));
  expect(screen.queryByTestId("task-retry-offline:sub_failed_demo")).toBeNull();
  fireEvent.click(screen.getByTestId("task-retry:sub_failed_demo"));
  expect(screen.getByTestId("subtask-retry-confirm")).toBeEnabled();
});

it("shows the options of a question and answers it with the one that was pressed", async () => {
  const { source } = open();
  const task = { ...source.subtasks().find(other => other.id === "sub_failed_demo")!, state: "waiting_input" as const, pendingPrompt: "用哪个缓存？", question: { id: "q_1", options: ["Redis", "内存"] } };
  const reply = vi.spyOn(source, "replyToSubtask").mockResolvedValue(undefined);
  render(<SharedTaskActions task={task} source={source} onOpenThread={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Redis" }));
  await waitFor(() => expect(reply).toHaveBeenCalledWith(task.id, "Redis", "q_1"));
  await waitFor(() => expect(screen.getByRole("button", { name: "内存" })).toBeEnabled());
  fireEvent.change(screen.getByRole("textbox", { name: "回复子任务" }), { target: { value: "都不用" } });
  fireEvent.click(screen.getByTestId(`task-reply-send:${task.id}`));
  await waitFor(() => expect(reply).toHaveBeenLastCalledWith(task.id, "都不用", "q_1"));
});
