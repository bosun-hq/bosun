import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type SubtaskIntegration, type SubtaskItem } from "@bosun/client-core";
import { App } from "./App.tsx";
import { pressGuard } from "./components/cards/Card.tsx";
import { DetailsPanel } from "./components/DetailsPanel.tsx";
import { stageLook, SubtaskStage } from "./components/SubtaskStages.tsx";
import { mattersOf } from "./state/matters.ts";

const THREAD = "thr_stages";
const FILTER = "tsk_stage_filter";
const guard = pressGuard.ms;
beforeEach(() => { pressGuard.ms = 0; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); pressGuard.ms = guard; });

const show = (width = 1440) => {
  window.innerWidth = width;
  window.innerHeight = 900;
  window.dispatchEvent(new Event("resize"));
  const source = new DemoDataSource();
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`));
  return source;
};
const taskOf = (source: DemoDataSource, id = FILTER) => source.subtasks().find(task => task.id === id)!;
const stage = (task: SubtaskItem, source: DemoDataSource) => render(<SubtaskStage task={task} siblings={source.subtasks()} source={source} />);
const having = (integration: Partial<SubtaskIntegration>): SubtaskItem => {
  const task = taskOf(new DemoDataSource());
  return { ...task, id: "tsk_other", integration: { ...task.integration!, ...integration } };
};

it("shows what would be merged and merges it", async () => {
  const source = show();
  const card = screen.getByTestId(`subtask:${FILTER}`);
  expect(within(card).getByTestId(`subtask-state:${FILTER}`)).toHaveTextContent("等你合并");
  expect(within(card).getByTestId(`stage:${FILTER}`)).toHaveTextContent("合并进 bosun/thr_stages");
  expect(within(card).getByTestId(`stage-files:${FILTER}`)).toHaveTextContent("3 个文件+172 −7");
  expect(within(card).getByTestId(`stage-review:${FILTER}`)).toHaveTextContent("检查通过 · 检查标签筛选的改动");
  const decide = vi.spyOn(source, "integrateSubtask");
  fireEvent.click(within(card).getByTestId(`stage-merge:${FILTER}`));
  await waitFor(() => expect(within(card).getByTestId(`subtask-state:${FILTER}`)).toHaveTextContent("已合并"));
  expect(decide).toHaveBeenCalledWith(FILTER, { action: "merge" });
  expect(screen.queryByTestId(`needs-you:${FILTER}`)).toBeNull();
  expect(within(card).queryByTestId(`stage-merge:${FILTER}`)).toBeNull();
});

it("sends a subtask back only with a reason, and keeps the reason when that fails", async () => {
  const source = new DemoDataSource();
  const decide = vi.spyOn(source, "integrateSubtask").mockRejectedValueOnce(new Error("提交刚刚变过")).mockResolvedValue(undefined);
  stage(taskOf(source), source);
  fireEvent.click(screen.getByTestId(`stage-return:${FILTER}`));
  expect(screen.getByTestId(`stage-return-send:${FILTER}`)).toBeDisabled();
  fireEvent.change(screen.getByLabelText("退回原因"), { target: { value: " 空标签也要能筛 " } });
  fireEvent.click(screen.getByTestId(`stage-return-send:${FILTER}`));
  expect(await screen.findByTestId(`stage-error:${FILTER}`)).toHaveTextContent("提交刚刚变过");
  expect(screen.getByLabelText("退回原因")).toHaveValue(" 空标签也要能筛 ");
  fireEvent.click(screen.getByTestId(`stage-return-send:${FILTER}`));
  await waitFor(() => expect(screen.queryByLabelText("退回原因")).toBeNull());
  expect(decide).toHaveBeenLastCalledWith(FILTER, { action: "return", reason: "空标签也要能筛" });
});

it("does not take a press that was meant for other commits", async () => {
  pressGuard.ms = 60;
  const source = new DemoDataSource();
  const task = taskOf(source);
  const view = stage(task, source);
  await waitFor(() => expect(screen.getByTestId(`stage-merge:${FILTER}`)).toBeEnabled());
  view.rerender(<SubtaskStage task={{ ...task, integration: { ...task.integration!, head: "a".repeat(40) } }} siblings={[]} source={source} />);
  expect(screen.getByTestId(`stage-merge:${FILTER}`)).toBeDisabled();
  await waitFor(() => expect(screen.getByTestId(`stage-merge:${FILTER}`)).toBeEnabled());
});

it("lists stages under 需要你 and starts one from the panel", async () => {
  const source = show();
  expect(screen.getByTestId("needs-you-count")).toHaveTextContent("需要你 · 2");
  fireEvent.click(screen.getByRole("button", { name: "需要你处理 2 项，第一项是等你合并：合并「实现标签筛选和界面」" }));
  const row = within(screen.getByTestId("desktop-split-pane")).getByTestId("plan-matter:tsk_stage_docs");
  fireEvent.click(within(row).getByTestId("plan-matter-toggle:tsk_stage_docs"));
  fireEvent.click(within(row).getByTestId("stage-start:tsk_stage_docs"));
  await waitFor(() => expect(taskOf(source, "tsk_stage_docs").state).toBe("running"));
  await waitFor(() => expect(screen.getByTestId("needs-you-count")).toHaveTextContent("需要你 · 1"));
  // A decided stage is no entry of what was decided.
  expect(mattersOf(source.thread(THREAD)!.items)).toMatchObject({ open: [{ id: FILTER }], handled: [] });
});

it("says why nothing can be merged, without asking the person", () => {
  const source = new DemoDataSource();
  const said = (integration: Partial<SubtaskIntegration>) => {
    cleanup();
    stage(having(integration), source);
    expect(screen.queryByRole("button", { name: "合并" })).toBeNull();
    return screen.getByTestId("stage:tsk_other");
  };
  expect(within(said({ state: "conflict", conflicts: ["src/a.ts"] })).getByLabelText("有冲突的文件")).toHaveTextContent("src/a.ts");
  expect(said({ state: "changes", review: { task: "r", verdict: "changes", findings: ["缺少测试"] } })).toHaveTextContent("缺少测试");
  expect(said({ state: "stale" })).toHaveTextContent("需要重新检查");
  expect(said({ state: "queued", reason: "target_dirty" })).toHaveTextContent("工作区里有未提交的改动");
  expect(said({ state: "unavailable", reason: "unrelated_history" })).toHaveTextContent("没有共同的历史");
  expect(stageLook(having({ state: "merged", reason: "no_changes" }))?.label).toBe("没有新提交");
});

it("draws nothing for a subtask without stages, and no buttons for a source that cannot decide", () => {
  const source = new DemoDataSource();
  const { integration: _, ...plain } = taskOf(source);
  expect(stage(plain, source).container).toBeEmptyDOMElement();
  cleanup();
  Object.assign(source, { integrateSubtask: undefined });
  stage(taskOf(source), source);
  expect(screen.queryByTestId(`stage-merge:${FILTER}`)).toBeNull();
});

it("changes when the machine asks, and hides that where it cannot merge", async () => {
  const source = new DemoDataSource();
  const details = () => (
    <DetailsPanel source={source} snapshot={source.thread(THREAD)!} machine={null} subtasks={source.subtasks().filter(task => task.parentThreadId === THREAD)} beside
      onClose={() => {}} onOpenMachineSettings={() => {}} onOpenThread={() => {}} onOpenArtifact={() => {}} />
  );
  const set = vi.spyOn(source, "setStageLevel").mockRejectedValueOnce(new Error("机器离线"));
  const { rerender } = render(details());
  expect(screen.getByTestId("stage-level:each")).toBeChecked();
  expect(screen.getByTestId("stage-level")).toHaveTextContent("没有冲突、检查通过就直接合并，不再问你");
  expect(screen.getByTestId(`details-subtask:${FILTER}`)).toHaveTextContent("等你合并");
  fireEvent.click(screen.getByTestId("stage-level:auto"));
  expect(await screen.findByTestId("stage-level-error")).toHaveTextContent("机器离线");
  expect(screen.getByTestId("stage-level:each")).toBeChecked();
  fireEvent.click(screen.getByTestId("stage-level:auto"));
  await waitFor(() => expect(source.stageLevel(THREAD)).toBe("auto"));
  expect(set).toHaveBeenLastCalledWith(THREAD, "auto");
  rerender(details());
  expect(screen.getByTestId("stage-level:auto")).toBeChecked();
  vi.spyOn(source, "stageLevel").mockReturnValue(undefined);
  rerender(details());
  expect(screen.queryByTestId("stage-level")).toBeNull();
});

it("opens a file to the lines since the base of the change", async () => {
  const source = new DemoDataSource();
  const read = vi.spyOn(source, "workspaceDiff");
  const task = taskOf(source);
  stage(task, source);
  const { path } = task.integration!.files![0]!;
  fireEvent.click(screen.getByTestId(`stage-file:${path}`));
  expect(await screen.findByText(/withTags/)).toBeInTheDocument();
  expect(read).toHaveBeenCalledWith(task.childThreadId, { path, kind: "update" }, task.integration!.base);
});
