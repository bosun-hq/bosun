import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { buildProjectHomes, DemoDataSource, type BosunDataSource, type TimelineItem } from "@bosun/client-core";
import { App } from "./App.tsx";
import { groupDispatched } from "./components/DispatchedTasks.tsx";
import { NewProjectDialog } from "./components/NewProjectDialog.tsx";

const BOSUN = "remote:github.com/bosun-hq/bosun";

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

let demo: DemoDataSource;
beforeEach(() => {
  demo = new DemoDataSource();
});
afterEach(() => {
  cleanup();
  demo.close();
});

describe("groupDispatched", () => {
  it("hangs a run of subtasks from the message before it", () => {
    const item = (kind: string, id: string) => ({ kind, id }) as TimelineItem;
    const groups = groupDispatched([
      item("subtask", "s0"),
      item("user", "u1"),
      item("subtask", "s1"),
      item("tool", "t1"),
      item("subtask", "s2"),
      item("assistant", "a1"),
      item("subtask", "s3"),
    ]);
    expect([...groups].map(([id, list]) => [id, list.map(s => s.id)])).toEqual([
      ["s0", ["s0"]],
      ["s1", ["s1", "s2"]],
      ["s2", []],
      ["s3", ["s3"]],
    ]);
  });
});

describe("project page", () => {
  it("shows the sections beside the project's name on a desktop", () => {
    setWidth(1440);
    render(<App initialSource={demo} />);
    const pinned = screen.getByTestId("sidebar-pinned");
    expect(within(pinned).getByTestId(`project-row:${BOSUN}`)).toBeInTheDocument();
    expect(within(pinned).queryByTestId("project-row:project:inference-engine")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    const tabs = screen.getByTestId("project-tabs");
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_bosun_main");
    fireEvent.click(within(tabs).getByTestId("project-tab:tasks"));
    expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("project-screen")).queryByTestId("project-tabs")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-row:thr_web_push")).toBeInTheDocument();
    expect(screen.queryByTestId("task-row:thr_kv_cache")).not.toBeInTheDocument();
  });

  it("puts the tools under 更多 on a phone", () => {
    setWidth(375);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    expect(screen.getByTestId("project-tab:tasks")).toBeInTheDocument();
    expect(screen.queryByTestId("project-tab:plans")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-tab:more"));
    fireEvent.click(screen.getByTestId("project-more:plans"));
    expect(screen.getByTestId("plan-delivery-panel")).toBeInTheDocument();
  });
});

describe("NewProjectDialog", () => {
  function open(source: BosunDataSource = demo) {
    const calls = { onClose: vi.fn(), onOpenProject: vi.fn(), onCreated: vi.fn(), onAddFolder: vi.fn() };
    render(<NewProjectDialog source={source} homes={buildProjectHomes(source.machines(), source.threads())} {...calls} />);
    return calls;
  }
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it("creates a project without a directory and sends its goal and files as the first message", async () => {
    setWidth(1440);
    const create = vi.spyOn(demo, "createThread");
    const send = vi.spyOn(demo, "sendMessage");
    const { onCreated } = open();
    expect(screen.getByTestId("new-project-submit")).toBeDisabled();
    type("new-project-name", "接口性能");
    type("new-project-goal", "降到 200 毫秒");
    fireEvent.change(screen.getByTestId("new-project-files"), { target: { files: [new File(["x"], "log.txt")] } });
    expect(screen.getByTestId("new-project-file:log.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("new-project-submit"));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ role: "project", title: "接口性能", workspaceMode: "scratch" });
    expect(send).toHaveBeenCalledWith(onCreated.mock.calls[0]![0], "降到 200 毫秒", [expect.objectContaining({ name: "log.txt" })]);
  });

  it("does not create a second project when only the first message failed", async () => {
    const create = vi.spyOn(demo, "createThread");
    vi.spyOn(demo, "sendMessage").mockRejectedValueOnce(new Error("中继断开"));
    const { onCreated } = open();
    type("new-project-name", "接口性能");
    type("new-project-goal", "降到 200 毫秒");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    expect(await screen.findByRole("alert")).toHaveTextContent("中继断开");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("asks before it drops what was typed", () => {
    const { onClose } = open();
    type("new-project-name", "接口性能");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("new-project-discard"));
    expect(onClose).toHaveBeenCalled();
  });

  it("opens the project that a chosen directory already belongs to", () => {
    const { onOpenProject } = open();
    fireEvent.click(screen.getByTestId("new-project-add"));
    fireEvent.click(screen.getByRole("option", { name: "bosun" }));
    expect(screen.getByTestId("new-project-folder")).toHaveTextContent("bosun");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    expect(onOpenProject).toHaveBeenCalledWith(BOSUN);
  });

  it("offers no files where the session cannot send them", () => {
    Object.assign(demo, { sendsFiles: false });
    open();
    expect(screen.getByTestId("new-project-add")).toHaveTextContent("添加目录");
    fireEvent.click(screen.getByTestId("new-project-add"));
    expect(screen.queryByRole("option", { name: "添加文件…" })).not.toBeInTheDocument();
  });
});

describe("composer", () => {
  it("has no attach button where the session cannot send files", () => {
    setWidth(1440);
    Object.assign(demo, { sendsFiles: false });
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    expect(screen.getByTestId("composer-input")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-attach-btn")).not.toBeInTheDocument();
    fireEvent.paste(screen.getByTestId("composer-input"), {
      clipboardData: { files: [new File(["x"], "a.png")], getData: () => "" },
    });
    expect(screen.queryByTestId("attachment-tray")).not.toBeInTheDocument();
    expect(screen.getByText("这里暂时不能附带文件")).toBeInTheDocument();
  });
});
