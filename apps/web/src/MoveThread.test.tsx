import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProtocolError } from "@bosun/protocol";
import { DemoDataSource, type Machine, type MoveThreadResult, type ThreadMoveStatus } from "@bosun/client-core";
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
    // Two machines of one name are told apart as in the list of machines.
    changeMachine(GPU, { name: "MacBook Pro" });
    expect(screen.getByTestId("thread-earlier").textContent).toMatch(/从 MacBook Pro \((\w+)\) 搬到了 MacBook Pro \((?!\1)\w+\)/);
    click("thread-earlier-open");
    expect(shown()).toBe(CHAT);
    expect(screen.getByTestId("thread-moved")).toHaveTextContent("已搬到 gpu-box-01");
    expect(screen.queryByTestId("composer-input")).not.toBeInTheDocument();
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
    expect(await screen.findByTestId("move-error")).toHaveTextContent("还有没结束的子任务，先结束它们。原来的线程没有变");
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
    expect(screen.getByTestId("thread-moving")).toHaveTextContent("正在搬到 build-arm-02中途停下了，还没有搬完。3 分钟后可以取消。");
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

  /** A move that ends when the test says so, with nothing left behind unless given. */
  const holdMove = () => {
    let release!: (left?: Partial<MoveThreadResult>) => void;
    const gate = new Promise<Partial<MoveThreadResult>>(resolve => (release = (left = {}) => resolve(left)));
    const move = demo.moveThread.bind(demo);
    vi.spyOn(demo, "moveThread").mockImplementation(async (id, to) => {
      const done = await move(id, to);
      return { ...done, skipped: [], skippedMore: 0, schedules: 0, ...(await gate) };
    });
    return async (left?: Partial<MoveThreadResult>) => {
      await waitFor(() => expect(demo.threads().some(t => t.id === CHAT)).toBe(false), { timeout: 4_000 });
      await act(async () => release(left));
    };
  };
  const moveAway = () => {
    openDialog();
    click("move-submit");
    fireEvent.keyDown(window, { key: "Escape" });
  };
  /** The same move, made on another device. */
  const moveElsewhere = () => {
    const { runtimeId, permissionMode } = demo.thread(CHAT)!.summary.location;
    const projectId = demo.machines().find(m => m.id === ARM)!.projects.find(p => p.name === "bosun")!.id;
    return act(() => demo.moveThread(CHAT, { machineId: ARM, projectId, runtimeId, permissionMode }));
  };
  const input = () => screen.getByTestId("composer-input");
  const OTHER = "thr_web_push";

  it("does not pull the user out of another thread when a move ends", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    const end = holdMove();
    moveAway();
    click(`thread-row:${OTHER}`);
    expect(shown()).toBe(OTHER);
    await end();
    await waitFor(() => expect(screen.queryByTestId("move-thread-dialog")).not.toBeInTheDocument());
    expect(shown()).toBe(OTHER);
  });

  it("opens the new thread when the user still looks at the old one", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    const end = holdMove();
    moveAway();
    await end();
    await waitFor(() => expect(demo.thread(shown())!.summary.continues).toBe(CHAT));
  });

  it("shows what stayed behind while the settings are open", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    const end = holdMove();
    moveAway();
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument();
    await end({ skipped: [".env.local"], schedules: 2 });
    const report = await screen.findByTestId("move-report");
    expect(report).toBeVisible();
    expect(report).toHaveTextContent("取消了 2 个定时任务");
    click("move-open");
    expect(demo.thread(shown())!.summary.continues).toBe(CHAT);
  });

  it("keeps the dialog of another thread open when a move ends, and shows its report after that", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    const end = holdMove();
    moveAway();
    click(`thread-row:${OTHER}`);
    openOtherDialog();
    await end({ skipped: [".env"] });
    expect(screen.getAllByTestId("move-thread-dialog").filter(d => !d.hidden)).toHaveLength(1);
    expect(screen.getByTestId("move-submit")).toBeVisible();
    expect(screen.getByTestId("move-report")).not.toBeVisible();
    fireEvent.click(screen.getByText("取消", { selector: ".bosun-modal__foot button" }));
    expect(screen.getByTestId("move-report")).toBeVisible();
  });
  function openOtherDialog() {
    click("chrome-thread-title");
    click("thread-move-btn");
  }

  it("carries the draft over when the thread was moved on another device", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    fireEvent.change(input(), { target: { value: "还没写完" } });
    await moveElsewhere();
    click("thread-moved-open");
    expect(demo.thread(shown())!.summary.continues).toBe(CHAT);
    expect(input()).toHaveValue("还没写完");
  });

  it("keeps unsaved project edits when the chat moves", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    click("project-tab:context");
    fireEvent.change(screen.getByTestId("project-context-goal"), { target: { value: "写到一半" } });
    await moveElsewhere();
    expect(screen.getByTestId("project-context-goal")).toHaveValue("写到一半");
    const save = vi.spyOn(demo, "setProjectContext");
    click("project-context-save");
    const next = demo.threads().find(t => t.continues === CHAT)!.id;
    await waitFor(() => expect(save).toHaveBeenCalledWith(next, expect.objectContaining({ goal: "写到一半" })));
    await waitFor(() => expect(screen.queryByTestId("project-context-save")).not.toBeInTheDocument());
  });

  it("lists what waits for the old machine, on the old thread and on the new one", async () => {
    endSubtasks();
    openChat();
    changeMachine(ARM, { online: true });
    changeMachine(MAC, { online: false });
    const waiting = [
      { id: "w1", text: "先跑测试", files: 0, sentAt: 1 },
      { id: "w2", text: "再发一版", files: 0, sentAt: 2, unknown: true },
    ];
    vi.spyOn(demo, "waitingMessages").mockImplementation(id => (id === CHAT ? waiting : []));
    const dismiss = vi.spyOn(demo, "dismissWaitingMessage").mockResolvedValue();
    await moveElsewhere();
    const texts = () => screen.getAllByTestId("waiting-message").map(m => m.textContent);
    const expected = ["先跑测试等 MacBook Pro 上线", "再发一版可能已经送到，请先看看对话再决定要不要重发"];
    expect(shown()).toBe(CHAT);
    expect(texts()).toEqual(expected);
    click("thread-moved-open");
    expect(shown()).not.toBe(CHAT);
    expect(texts()).toEqual(expected);
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    expect(dismiss).toHaveBeenCalledWith(CHAT, "w2");
  });

  it("says that messages for a removed machine did not arrive", () => {
    openChat();
    vi.spyOn(demo, "waitingMessages").mockImplementation(id => (id === CHAT ? [{ id: "w1", text: "先跑测试", files: 0, sentAt: 1 }] : []));
    const { threadsMap } = demo as unknown as { threadsMap: Map<string, { summary: { location: { machineRemoved?: boolean } } }> };
    threadsMap.get(CHAT)!.summary.location.machineRemoved = true;
    changeMachine(ARM, {});
    expect(screen.getByTestId("waiting-message")).toHaveTextContent("先跑测试没有送达");
    expect(screen.getByRole("button", { name: "移除" })).toBeInTheDocument();
  });
});
