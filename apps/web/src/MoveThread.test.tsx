import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProtocolError } from "@bosun/protocol";
import { DemoDataSource, type Machine, type ThreadMoveStatus } from "@bosun/client-core";
import { App } from "./App.tsx";

const BOSUN = "remote:github.com/bosun-hq/bosun";
const MAC = "dev_macbook_pro";
const GPU = "dev_gpu_box_01";
const ARM = "dev_build_arm_02";
const CHAT = "thr_bosun_main";

let demo: DemoDataSource;
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const shown = () => screen.getByTestId("thread-screen").getAttribute("data-thread-id")!;
function changeMachine(id: string, change: Partial<Machine>) {
  act(() => {
    Object.assign(demo.machines().find(m => m.id === id)!, change);
    (demo as unknown as { emit(e: { type: "machines" }): void }).emit({ type: "machines" });
  });
}
function openChat(width = 1440) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  render(<App initialSource={demo} />);
  click(`project-row:${BOSUN}`);
}
function openDialog() {
  click("chrome-thread-title");
  click("thread-move-btn");
  return screen.getByTestId("move-thread-dialog");
}

/** A thread with open subtasks cannot move. */
function endSubtasks() {
  for (const item of demo.thread(CHAT)!.items) if (item.kind === "subtask") item.state = "done";
}

beforeEach(() => {
  demo = new DemoDataSource();
});
afterEach(() => {
  cleanup();
  demo.close();
});

describe("moving a thread to another machine", () => {
  it("clones the missing repository, moves the main chat, and lists what stayed behind", async () => {
    endSubtasks();
    openChat();
    const dialog = openDialog();
    expect(within(dialog).queryByTestId(`move-target:${MAC}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`move-target:${ARM}`)).toHaveTextContent("离线，最后同步 18 分钟前");
    expect(screen.getByTestId(`move-target:${GPU}`)).toHaveTextContent("没有这个仓库");
    expect(screen.getByTestId("move-submit")).toBeDisabled();
    expect(screen.queryByTestId("move-offline-warning")).not.toBeInTheDocument();

    click(`move-clone:${GPU}`);
    await screen.findByTestId("folder:work");
    click("add-repository-submit");
    await waitFor(() => expect(screen.getByTestId("move-submit")).toBeEnabled());
    expect(dialog).toHaveTextContent("密钥和 .env 等凭据文件");
    expect(dialog).toHaveTextContent("项目的目标、规则和决定");
    click("move-submit");
    expect(screen.getByTestId("move-running")).toHaveTextContent("正在搬到 gpu-box-01");
    expect(await screen.findByTestId("thread-moving")).toHaveTextContent("正在搬到 gpu-box-01");

    const report = await screen.findByTestId("move-report", undefined, { timeout: 4_000 });
    expect(report).toHaveTextContent("2 个凭据文件留在 MacBook Pro");
    expect(report).toHaveTextContent(".env.local");
    click("move-open");
    const next = shown();
    expect(next).not.toBe(CHAT);
    expect(demo.thread(next)?.summary).toMatchObject({ continues: CHAT, role: "project", location: { machineId: GPU } });
    // Still the project's page.
    expect(screen.getByTestId("project-tabs")).toBeInTheDocument();

    expect(screen.getByTestId("thread-earlier")).toHaveTextContent("从 MacBook Pro 搬到了 gpu-box-01");
    click("thread-earlier-open");
    expect(shown()).toBe(CHAT);
    expect(screen.getByTestId("thread-moved")).toHaveTextContent("已搬到 gpu-box-01");
    expect(screen.queryByTestId("composer-textarea")).not.toBeInTheDocument();
    click("thread-moved-open");
    expect(shown()).toBe(next);
  });

  it("warns that an unreachable machine may still be working", async () => {
    openChat();
    changeMachine(ARM, { online: true });
    changeMachine(MAC, { online: false, lastSeenAt: Date.now() - 5 * 60_000 });
    click("offline-move-btn");
    const warning = screen.getByTestId("move-offline-warning");
    expect(warning).toHaveTextContent("联系不上 MacBook Pro");
    expect(warning).toHaveTextContent("可能还在继续工作");
    expect(screen.getByTestId("move-thread-dialog")).toHaveTextContent("带不走没有推送的提交和改动");
    click("move-submit");
    await waitFor(() => expect(shown()).not.toBe(CHAT), { timeout: 4_000 });
    expect(screen.queryByTestId("move-thread-dialog")).not.toBeInTheDocument();
    expect(demo.threads().some(t => t.id === CHAT)).toBe(false);
  });

  it("says why the machine refused, and leaves the thread as it was", async () => {
    openChat();
    changeMachine(ARM, { online: true });
    openDialog();
    click("move-submit");
    expect(await screen.findByTestId("move-error")).toHaveTextContent("还有没结束的子任务，先结束它们。 原来的线程没有变");
    fireEvent.click(within(screen.getByTestId("move-thread-dialog")).getByText("取消"));
    expect(shown()).toBe(CHAT);
    expect(screen.queryByTestId("thread-moving")).not.toBeInTheDocument();
  });

  it("goes on in the background when the dialog is closed", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    openDialog();
    click("move-submit");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("move-thread-dialog")).not.toBeVisible();
    await waitFor(() => expect(screen.getByTestId("move-thread-dialog")).toBeVisible(), { timeout: 4_000 });
    expect(screen.getByTestId("move-report")).toBeInTheDocument();
  });

  it("offers to finish or cancel a move that stopped", async () => {
    let status: ThreadMoveStatus | undefined = {
      step: "stopped", machineId: ARM, machineName: "build-arm-02", canFinish: true, cancelAt: Date.now() + 170_000,
    };
    vi.spyOn(demo, "threadMove").mockImplementation(id => (id === CHAT ? status : undefined));
    vi.spyOn(demo, "finishMove").mockRejectedValue(new ProtocolError("package_unavailable", "x"));
    const cancel = vi.spyOn(demo, "cancelMove").mockImplementation(async () => void (status = undefined));
    openChat(375);
    expect(screen.getByTestId("thread-moving")).toHaveTextContent("正在搬到 build-arm-02中途停下了，还没有搬完。 3 分钟后可以取消。");
    expect(screen.queryByTestId("thread-move-cancel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("thread-move-btn")).not.toBeInTheDocument();

    status = { ...status, cancelAt: 0 };
    changeMachine(ARM, {});
    click("thread-move-finish");
    expect(await screen.findByTestId("move-error")).toHaveTextContent("可以在线程里接着搬，或者取消。");
    fireEvent.click(within(screen.getByTestId("move-thread-dialog")).getByText("关闭"));
    click("thread-move-cancel");
    await waitFor(() => expect(screen.queryByTestId("thread-moving")).not.toBeInTheDocument());
    expect(cancel).toHaveBeenCalledWith(CHAT);
  });
});
