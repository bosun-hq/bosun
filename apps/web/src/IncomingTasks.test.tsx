import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type IncomingTask } from "@bosun/client-core";
import { App } from "./App.tsx";
import { TaskList } from "./components/TaskList.tsx";

const TEXT = "把推送失败时的重试改成指数退避。\n先看 relay/src/push.ts，再补一个会失败两次的测试。";
const task: IncomingTask = {
  id: "thr_in:req_1",
  threadId: "thr_in",
  requestId: "req_1",
  sourceId: "dev_gpu_box_01",
  sourceName: "gpu-box-01",
  targetId: "dev_macbook_pro",
  targetName: "MacBook Pro",
  targetOnline: true,
  location: {
    machineId: "dev_macbook_pro", machineName: "MacBook Pro", runtimeId: "codex", runtime: "Codex", project: "bosun", projectId: "prj_bosun",
    path: "/Users/demo/Desktop/project/bosun", branch: "", workspaceMode: "main", model: "", permissionMode: "auto_edit",
  },
  mode: "auto",
  text: TEXT,
  textComplete: true,
  onceOnly: false,
  unsupported: false,
  expiresAt: Date.now() + 3 * 3_600_000 + 60_000,
  state: "pending",
  ts: Date.now(),
};

let demo: DemoDataSource;
beforeEach(() => {
  demo = new DemoDataSource();
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
});
afterEach(() => {
  cleanup();
  demo.close();
});

const list = (source = demo) => render(<TaskList source={source} desktop onOpenTarget={vi.fn()} onOpenThread={vi.fn()} />);

describe("a task from another machine", () => {
  it("shows everything the user signs for under 等你处理, and accepts it there", async () => {
    demo.offerIncomingTask(task);
    const decide = vi.spyOn(demo, "decideIncomingTask");
    list();
    const card = within(screen.getByTestId("task-group-needs_you")).getByTestId("incoming-task:req_1");
    for (const text of ["gpu-box-01", "MacBook Pro · Codex", "/Users/demo/Desktop/project/bosun", "自动修改文件，其他操作可能会询问", "3 小时后过期"]) {
      expect(card.textContent).toContain(text);
    }
    expect(within(card).getByTestId("incoming-text:req_1").textContent).toBe(TEXT);
    fireEvent.click(within(card).getByTestId("incoming-remember:req_1"));
    await act(async () => void fireEvent.click(within(card).getByTestId("incoming-accept:req_1")));
    expect(decide).toHaveBeenCalledWith(task.id, "accept", true);
  });

  it("names the model, and says when the task belongs to no project", () => {
    demo.offerIncomingTask({ ...task, location: { ...task.location, project: "", path: "", workspaceMode: "scratch", model: "gpt-6", effort: "high" } });
    list();
    const card = screen.getByTestId("incoming-task:req_1");
    expect(card.textContent).toContain("MacBook Pro · Codex · gpt-6 · 推理强度高");
    expect(card.textContent).toContain("不属于任何项目");
  });

  it("cannot be accepted while part of the text is missing", () => {
    demo.offerIncomingTask({ ...task, textComplete: false });
    list();
    expect(screen.getByTestId("incoming-accept:req_1")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("incoming-decline:req_1")).toHaveProperty("disabled", false);
    expect(screen.getByTestId("incoming-block:req_1").textContent).toContain("看不到全文");
  });

  it("offers no standing answer for a task that is decided once", () => {
    demo.offerIncomingTask({ ...task, onceOnly: true });
    list();
    expect(screen.queryByTestId("incoming-remember:req_1")).toBeNull();
  });

  it("says why the machine refused and stays open", async () => {
    demo.offerIncomingTask(task);
    vi.spyOn(demo, "decideIncomingTask").mockRejectedValue(new Error("这个任务已经不再等待处理。"));
    list();
    await act(async () => void fireEvent.click(screen.getByTestId("incoming-decline:req_1")));
    expect(screen.getByRole("alert").textContent).toContain("不再等待处理");
  });

  it("opens from the sidebar as a dialog instead of an empty session", async () => {
    demo.offerIncomingTask(task);
    render(<App initialSource={demo} />);
    fireEvent.click(await screen.findByTestId("attention-item:req_1"));
    const dialog = screen.getByTestId("incoming-task-dialog");
    expect(dialog.textContent).toContain("gpu-box-01");
    await act(async () => void fireEvent.click(within(dialog).getByTestId("incoming-decline:req_1")));
    await waitFor(() => expect(screen.queryByTestId("incoming-task-dialog")).toBeNull());
    expect(screen.queryByTestId("attention-item:req_1")).toBeNull();
  });
});
