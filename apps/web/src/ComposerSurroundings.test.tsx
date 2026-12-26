import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type Machine, type ThreadSnapshot, type ThreadSummary } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

let source: DemoDataSource;
let thread: ThreadSummary;
let shown: ThreadSnapshot;

beforeEach(() => {
  source = new DemoDataSource();
  thread = source.threads().find(t => t.workspace && !t.archived)!;
  shown = source.thread(thread.id)!;
  change({ workspace: thread.workspace!, running: false, waiting: [] });
  vi.spyOn(source, "thread").mockImplementation(() => shown);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const change = (summary: Partial<ThreadSummary>) => { shown = { ...shown, summary: { ...shown.summary, ...summary } }; };
const machine = () => source.machines().find(m => m.id === thread.location.machineId)!;

function ui(props: Partial<React.ComponentProps<typeof ThreadScreen>> = {}) {
  return (
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={thread.id} desktop showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} {...props} />
    </PreferencesProvider>
  );
}

const press = async (testId: string) => { await act(async () => { fireEvent.click(screen.getByTestId(testId)); }); };
const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");

it("names the working tree of the thread, and pins it", async () => {
  const pin = vi.spyOn(source.machineTools!, "workspaceAction").mockResolvedValue();
  render(ui());
  expect(screen.getByTestId("workspace-chip")).toHaveTextContent(`bosun/${thread.id} · 新工作树`);
  await press("workspace-chip");
  expect(screen.getByTestId("workspace-facts")).toHaveTextContent("新工作树 · 基于");
  await press("workspace-action:pin");
  expect(pin).toHaveBeenCalledWith(thread.location.machineId, { action: "pin", workspace: thread.workspace!.id });
  expect(screen.getByTestId("workspace-message")).toHaveTextContent("已固定，不会自动清理");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("workspace-details")).toBeNull();
});

it("offers to try again when the machine cannot get at a borrowed working tree, and a new thread once it is gone", async () => {
  const attachment = { workspace: "wtl_1", source: "linked", branch: "refs/heads/fix", state: "attached" } as const;
  delete shown.summary.workspace;
  change({ attachment });
  const list = vi.spyOn(source, "listFiles").mockRejectedValueOnce(Object.assign(new Error(), { code: "unavailable" }));
  const onNewThread = vi.fn();
  const { rerender } = render(ui());
  fireEvent.focus(input());
  fireEvent.change(input(), { target: { value: "@", selectionStart: 1 } });
  await waitFor(() => expect(screen.getByTestId("workspace-chip")).toHaveTextContent("暂时无法访问工作树"));
  await press("workspace-retry");
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId("workspace-chip")).toHaveTextContent("fix · 手动工作树");
  expect(screen.queryByTestId("workspace-retry")).toBeNull();

  change({ attachment: { ...attachment, state: "missing" } });
  rerender(ui({ onNewThread }));
  expect(screen.queryByTestId("composer-input")).toBeNull();
  await press("missing-new-thread");
  expect(onNewThread).toHaveBeenCalled();
});

it("switches the agent on again before the thread goes on", async () => {
  machine().disabledRuntimes = [thread.location.runtimeId];
  const enable = vi.spyOn(source, "setRuntimeEnabled").mockRejectedValueOnce(new Error());
  render(ui());
  expect(screen.queryByTestId("composer-input")).toBeNull();
  expect(screen.getByTestId("runtime-disabled")).toHaveTextContent(`这台机器已停用 ${thread.location.runtime}`);
  await press("runtime-enable");
  expect(screen.getByRole("alert")).toHaveTextContent("未能保存，请重试。");
  await press("runtime-enable");
  expect(enable).toHaveBeenLastCalledWith(machine().id, thread.location.runtimeId, true);
});

it("writes a task for another machine into the draft with /dispatch", async () => {
  const own = machine();
  const target: Machine = {
    ...own, id: "mch_target", name: "工作站", online: true, runsSubtasks: true, projects: [{ id: "prj_t", name: "bosun", path: "/b" }],
    runtimes: own.runtimes.map(r => ({ ...r, login: "logged_in" as const, healthy: true })), disabledRuntimes: [],
  };
  delete target.taskPolicy;
  vi.spyOn(source, "machines").mockReturnValue([{ ...own, runsSubtasks: true }, target, { ...target, id: "mch_off", name: "旧电脑", online: false }]);
  const send = vi.spyOn(source, "sendMessage");
  render(ui());
  fireEvent.focus(input());
  fireEvent.change(input(), { target: { value: "/dis" } });
  input().setSelectionRange(4, 4);
  fireEvent.select(input());
  fireEvent.keyDown(input(), { key: "Enter" });
  const menu = await screen.findByTestId("dispatch-menu");
  expect(within(menu).getByTestId("dispatch-machine:mch_off")).toBeDisabled();
  expect(within(menu).getByTestId("dispatch-machine:mch_off")).toHaveTextContent("离线");
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(screen.getByTestId("dispatch-crumb")).toHaveTextContent("工作站");
  fireEvent.keyDown(input(), { key: "ArrowLeft" });
  expect(screen.queryByTestId("dispatch-crumb")).toBeNull();
  fireEvent.keyDown(input(), { key: "ArrowRight" });
  await press("dispatch-runtime:codex");
  expect(screen.getByTestId("dispatch-crumb")).toHaveTextContent("工作站 · Codex");
  await press("dispatch-model:default");
  await press("dispatch-project:prj_t");
  expect(input().value).toMatch(/^请用 Bosun 把下面的任务派给另一台机器[^]*\n机器：工作站\nAgent：Codex\n[^]*项目：.*\n任务：$/);
  expect(input().value).not.toMatch(/mch_|prj_|spawn_task/);
  expect(send).not.toHaveBeenCalled();
});

it("keeps a mode that the thread cannot take while it works, and sends it afterwards", async () => {
  change({ running: true });
  const from = shown.summary.location.permissionMode;
  const to = from === "auto_edit" ? "approval_required" : "auto_edit";
  const set = vi.spyOn(source, "setThreadPermissionMode").mockRejectedValueOnce(Object.assign(new Error(), { code: "busy" })).mockResolvedValue();
  const { rerender } = render(ui());
  await press("mode-trigger");
  await press(`mode-option:${to}`);
  expect(screen.getByTestId("mode-trigger")).toHaveTextContent("待切换");
  change({ running: false });
  await act(async () => { rerender(ui()); });
  expect(set).toHaveBeenCalledTimes(2);
  expect(set).toHaveBeenLastCalledWith(thread.id, to);
  expect(screen.getByTestId("mode-trigger")).not.toHaveTextContent("待切换");
});
