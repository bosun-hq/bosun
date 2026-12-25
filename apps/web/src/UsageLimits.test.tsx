import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DemoDataSource, type SubtaskItem, type ThreadSnapshot, type UsagePause } from "@bosun/client-core";
import { ThreadLimitMark, UsageLimitSettings } from "./components/UsageLimits.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const HOUR = 3_600_000;
const source = new DemoDataSource();
const template = source.threads()[0]!;
const PAUSE: UsagePause = {
  pauseId: "pause_1", run: "run_1", account: "acct_1", window: "five_hour",
  resetAt: Date.now() + HOUR, resumeAt: null, autoResume: false, postponed: 0, since: Date.now(),
};
const { run: _, ...ATTEMPT } = PAUSE;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function paused(id: string, extra: Partial<SubtaskItem> = {}): SubtaskItem {
  return {
    kind: "subtask", id, parentThreadId: template.id, parentThreadTitle: "", childThreadId: `child_${id}`, title: id, machineId: "m_1", machine: "Mac mini",
    runtime: "Claude Code", state: "paused", summary: "", updatedAt: 1, ts: 1, usagePause: { ...ATTEMPT, attempt: `${id}.a1` }, ...extra,
  };
}

function show(change: Partial<ThreadSnapshot>, pause?: UsagePause) {
  const snapshot = source.thread(template.id)!;
  const { usagePause: __, ...summary } = snapshot.summary;
  const shown = { ...snapshot, queued: [], items: [], ...change, summary: { ...summary, running: false, waiting: [], ...(pause ? { usagePause: pause } : {}) } };
  vi.spyOn(source, "thread").mockReturnValue(shown);
  vi.spyOn(source, "subtasks").mockReturnValue(shown.items.filter(i => i.kind === "subtask"));
  const machines = source.machines().map(m => ({ ...m, supportsPauseActions: true }));
  vi.spyOn(source, "machines").mockReturnValue(machines);
  const resumeLimit = vi.fn(async () => true);
  Object.assign(source, { resumeLimit });
  render(
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={template.id} desktop showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>,
  );
  return { resumeLimit, machineId: summary.location.machineId };
}

const press = async (testId: string) => { await act(async () => { fireEvent.click(screen.getByTestId(testId)); }); };

it("holds messages while the thread is paused, and offers to go on after the reset", async () => {
  const { resumeLimit, machineId } = show({ queued: [{ id: "q_1", text: "再补一条说明", createdAt: 1 }] }, PAUSE);
  const [queue, steer, send, remove] = [
    vi.spyOn(source, "queueMessage").mockResolvedValue(), vi.spyOn(source, "steer").mockResolvedValue(),
    vi.spyOn(source, "sendMessage").mockResolvedValue(), vi.spyOn(source, "removeQueued").mockResolvedValue(),
  ];
  expect(screen.getByTestId("limit-strip:limited")).toHaveTextContent("已达到 Claude 用量上限");
  expect(screen.queryByTestId("queued")).toBeNull();
  expect(screen.getByTestId("limit-queued:0")).toHaveTextContent("排队 1 · 再补一条说明");

  const input = screen.getByTestId("composer-input");
  expect(input).toHaveAttribute("placeholder", "现在发送会排队，重置后按顺序发出");
  fireEvent.change(input, { target: { value: "跑完后开 PR" } });
  await press("queue-btn");
  expect(queue).toHaveBeenCalledWith(template.id, "跑完后开 PR", []);
  expect([steer, send].some(spy => spy.mock.calls.length > 0)).toBe(false);

  await act(async () => { fireEvent.click(within(screen.getByTestId("limit-queued:0")).getByRole("button", { name: "取消这条排队" })); });
  expect(remove).toHaveBeenCalledWith(template.id, "q_1");

  await press("strip-auto");
  expect(resumeLimit).toHaveBeenLastCalledWith({ machineId, threadId: template.id, pauseId: "pause_1", run: "run_1", enabled: true });
  await press("strip-end");
  expect(resumeLimit).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false, end: true }));
});

it("says why a paused thread did not go on", async () => {
  const { resumeLimit } = show({}, { ...PAUSE, autoResume: true, resumeAt: PAUSE.resetAt });
  resumeLimit.mockResolvedValueOnce(false);
  await press("strip-retry");
  expect(screen.getByTestId("strip-note")).toHaveTextContent(/^仍未重置，.+ 再试$/);
  resumeLimit.mockRejectedValueOnce(new Error("offline"));
  await press("strip-cancel");
  expect(screen.getByTestId("strip-note")).toHaveTextContent("无法更新，当前暂停状态可能已经变更");
});

it("answers one paused subtask on its own thread", async () => {
  const { resumeLimit } = show({ items: [paused("tsk_1")] });
  const cancel = vi.spyOn(source, "cancelSubtask").mockRejectedValueOnce(new Error("机器离线"));
  await press("resume:tsk_1");
  expect(resumeLimit).toHaveBeenCalledWith({ machineId: "m_1", threadId: "child_tsk_1", pauseId: "pause_1", attempt: "tsk_1.a1", enabled: true });
  await press("cancel:tsk_1");
  expect(cancel).toHaveBeenCalledWith("tsk_1");
  expect(screen.getByTestId("paused-error:tsk_1")).toHaveTextContent("机器离线");
});

it("puts subtasks that the same reset frees on one card, wherever they were started", async () => {
  const items = [paused("tsk_1"), paused("run", { state: "running" }), { kind: "assistant" as const, id: "a", md: "继续派发", ts: 1, streaming: false }, paused("tsk_2")];
  const { resumeLimit } = show({ items });
  const cancel = vi.spyOn(source, "cancelSubtask").mockResolvedValue();
  const group = screen.getByTestId("limit-group:tsk_1");
  expect(within(group).getByTestId("group-row:tsk_2")).toBeInTheDocument();
  expect(screen.queryByTestId("subtask:tsk_2")).toBeNull();
  expect(screen.getByTestId("waiting-footer")).toHaveTextContent("等待 3 个子任务 · 1 个运行中 · 2 个因用量暂停");
  await press("group-resume");
  expect(resumeLimit).toHaveBeenCalledTimes(2);
  await press("stop-all");
  expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual(["run", "tsk_1", "tsk_2"]);
});

it("explains the pause in the timeline and marks the row in the sidebar", async () => {
  const limit = { run: "run_1", account: "acct_1", window: "five_hour" as const, resetAt: PAUSE.resetAt, message: "resets 6pm" };
  show({ items: [{ kind: "notice", id: "n_1", code: "usage_limited", tone: "warning", title: "", body: "", quiet: true, ts: 1, limit }] }, PAUSE);
  await press("notice-details:n_1");
  expect(screen.getByTestId("notice-body:n_1")).toHaveTextContent(/会话（5 小时）.+resets 6pm/);
  cleanup();
  render(<ThreadLimitMark thread={template} subtasks={[paused("tsk_1")]} />);
  expect(screen.getByRole("img", { name: "1 个子任务因用量暂停" })).toHaveTextContent("1 暂停");
});

it("changes what happens at a limit, and says when that is not possible", async () => {
  const save = vi.fn().mockRejectedValue(new Error("offline"));
  const settings = () => <PreferencesProvider><UsageLimitSettings source={source} /></PreferencesProvider>;
  Object.assign(source, { usageLimitChoice: () => undefined, setUsageLimitChoice: save });
  const { rerender } = render(settings());
  expect(screen.getByTestId("usage-limit-settings")).toHaveTextContent("已连接并同步账号后可更新自动继续设置。");
  Object.assign(source, { usageLimitChoice: () => ({ onLimit: "ask", subtasks: true }) });
  rerender(settings());
  await press("limit-setting:auto");
  expect(save).toHaveBeenCalledWith({ onLimit: "auto" });
  expect(screen.getByRole("alert")).toHaveTextContent("无法更新用量设置，请重试。");
});
