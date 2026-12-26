import { buildProjectHomes, DemoDataSource } from "@bosun/client-core";
import { readRuntimeSummaries } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { createProjectChat } from "./components/createProjectChat.ts";
import { NewThreadScreen } from "./screens/NewThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import { isShortcut } from "./state/shortcuts.ts";

let demo: DemoDataSource;
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const write = (text: string) => fireEvent.change(screen.getByTestId("composer-input"), { target: { value: text } });
const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
const checked = (id: string) => screen.getByTestId(`new-thread-workspace:${id}`).getAttribute("aria-checked");
const send = async () => {
  const create = vi.spyOn(demo, "createThread");
  click("send-btn");
  await waitFor(() => expect(create).toHaveBeenCalled());
  return create.mock.calls[0]![0];
};

beforeEach(() => {
  setWidth(1280);
  localStorage.clear();
  demo = new DemoDataSource();
});
afterEach(() => {
  demo.close();
  vi.restoreAllMocks();
});

const open = () => {
  render(<App initialSource={demo} />);
  click("new-thread-btn");
};
const palette = () => within(screen.getByRole("dialog", { name: "选择项目" }));

describe("the project palette", () => {
  it("opens a repository into its machines, and starts on the one that is picked", async () => {
    open();
    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    const search = screen.getByTestId("project-search");
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Enter" });
    const members = palette().getAllByTestId(/^member:/);
    expect(members.map(row => row.textContent)).toEqual(["MacBook Pro", "build-arm-02"]);
    expect(members[0]).toHaveAttribute("data-current", "true");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryByTestId("project-picker")).not.toBeInTheDocument();
    expect(screen.getByTestId("location-pill")).toHaveTextContent("build-arm-02/bosun");
  });

  it("searches, filters by machine and starts without a project", async () => {
    open();
    click("new-thread-project-btn");
    const search = screen.getByTestId("project-search");
    fireEvent.change(search, { target: { value: "gpu-box" } });
    expect(palette().getAllByTestId(/^project:/).map(row => row.textContent)).toEqual([expect.stringContaining("inference-engine")]);
    fireEvent.change(search, { target: { value: "没有" } });
    fireEvent.click(palette().getByText("清除搜索"));
    fireEvent.keyDown(search, { key: "Tab" });
    expect(screen.getByTestId("machine-filter:all")).toHaveAttribute("aria-checked", "false");
    click("machine-filter:all");
    click("project:none");
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("临时对话");
    expect(checked("scratch")).toBe("true");
    expect(screen.getByTestId("new-thread-crumb")).toHaveTextContent(/^新线程$/);
    write("随便聊聊");
    expect(await send()).toMatchObject({ workspaceMode: "scratch" });
  });

  it("adds a directory that a machine proposes and picks it", async () => {
    open();
    click("new-thread-project-btn");
    fireEvent.click(palette().getByLabelText(/^添加 notes/));
    await waitFor(() => expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("notes"));
    expect(screen.queryByTestId("project-picker")).not.toBeInTheDocument();
  });
});

describe("where a new thread works", () => {
  it("takes a new working tree when the folder has changes, and says so", async () => {
    open();
    expect(checked("worktree")).toBe("true");
    expect(screen.getByTestId("new-thread-worktree-reason")).toHaveTextContent("当前目录有未提交改动");
    fireEvent.click(await screen.findByTestId("base-trigger"));
    fireEvent.click(within(screen.getByTestId("base-menu")).getByText("origin/main"));
    expect(screen.getByTestId("base-trigger")).toHaveTextContent("基于 origin/main");
    write("修登录");
    expect(await send()).toMatchObject({ workspaceMode: "worktree", base: "refs/remotes/origin/main" });
  });

  it("remembers what a thread of the project was created with, not what was only tried", async () => {
    open();
    click("new-thread-workspace:main");
    expect(screen.queryByTestId("new-thread-worktree-reason")).not.toBeInTheDocument();
    click("thread-row:thr_kv_cache");
    click("new-thread-btn");
    click("new-thread-project-btn");
    fireEvent.keyDown(screen.getByTestId("project-search"), { key: "1", ctrlKey: true });
    fireEvent.click(palette().getAllByTestId(/^member:/)[0]!);
    expect(checked("worktree")).toBe("true");
    click("new-thread-workspace:main");
    write("修登录");
    const input = await send();
    expect(input).toMatchObject({ workspaceMode: "main" });
    expect(input).not.toHaveProperty("base");
    await waitFor(() => expect(screen.queryByTestId("new-thread-screen")).not.toBeInTheDocument());
    click("new-thread-btn");
    expect(checked("main")).toBe("true");
  });

  it("joins a working tree that is there already", async () => {
    open();
    click("new-thread-workspace:attach");
    write("接着做");
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    const rows = await screen.findAllByTestId(/^attach-row:/);
    fireEvent.click(rows.find(row => !(row as HTMLButtonElement).disabled)!);
    expect(screen.getByTestId("attach-line")).toHaveTextContent("已有工作树 · ");
    expect(await send()).toMatchObject({ workspaceMode: "worktree", worktree: expect.any(String) });
  });

  it("says when the working trees cannot be read", async () => {
    vi.spyOn(demo.machineTools, "projectWorkspaces").mockRejectedValueOnce(new Error("x"));
    open();
    click("new-thread-workspace:attach");
    await waitFor(() => expect(screen.getByTestId("attach-state")).toHaveTextContent("无法读取工作树"));
    click("attach-retry");
    expect(await screen.findAllByTestId(/^attach-row:/)).not.toHaveLength(0);
  });

  it("uses sheets on a phone", async () => {
    setWidth(390);
    open();
    expect(screen.getByTestId("new-thread-body")).toHaveTextContent("在bosun里做点什么？");
    click("new-thread-workspace");
    fireEvent.click(within(screen.getByTestId("workspace-choice-sheet")).getByTestId("new-thread-workspace:attach"));
    fireEvent.click((await within(screen.getByTestId("attach-sheet")).findAllByTestId(/^attach-row:/))[0]!);
    expect(screen.queryByTestId("attach-sheet")).not.toBeInTheDocument();
    expect(screen.getByTestId("new-thread-target")).toHaveTextContent("已有工作树 · ");
  });
});

it("saves what was written as a task for later, with the text in the thread's composer", async () => {
  const create = vi.spyOn(demo, "createThread");
  open();
  expect(screen.queryByTestId("save-todo-thread")).not.toBeInTheDocument();
  write("请帮我修复一下：登录后闪退");
  click("save-todo-thread");
  await waitFor(() => expect(screen.queryByTestId("new-thread-screen")).not.toBeInTheDocument());
  expect(create.mock.calls[0]![0]).toMatchObject({ text: "" });
  const id = await create.mock.results[0]!.value as string;
  expect(demo.threads().find(t => t.id === id)).toMatchObject({ title: "登录后闪退", workStatus: { value: "todo" } });
  expect(screen.getByTestId("composer-input")).toHaveValue("请帮我修复一下：登录后闪退");
  act(() => click("new-thread-btn"));
  expect(screen.getByTestId("composer-input")).toHaveValue("");
});

it("knows the punctuation shortcuts while a Chinese input method is on", () => {
  const press = (key: string, code: string) => new KeyboardEvent("keydown", { key, code, ctrlKey: true });
  expect(isShortcut(press("。", "Period"), "model")).toBe(true);
  expect(isShortcut(press("，", "Comma"), "settings")).toBe(true);
  expect(isShortcut(press("、", "Backslash"), "split")).toBe(true);
  expect(isShortcut(press(":", "Period"), "model")).toBe(false);
});

it("offers no working tree in a folder without Git", async () => {
  vi.spyOn(demo.machineTools, "projectWorkspaces").mockRejectedValue(new ProtocolError("not_a_repo", "x"));
  open();
  await waitFor(() => expect(screen.getByTestId("new-thread-workspace:worktree")).toBeDisabled());
  expect(screen.getByTestId("new-thread-workspace:worktree")).toHaveAttribute("title", expect.stringContaining("不是 Git 仓库"));
  expect(screen.queryByTestId("new-thread-workspace:attach")).toBeNull();
  expect(checked("main")).toBe("true");
});

it("asks where to go on when the machine with the project's folder is gone", async () => {
  const chat = demo.threads().find(t => t.role === "project")!;
  const machines = demo.machines();
  const lost = { ...chat, id: "thr_lost", title: "旧项目", location: { ...chat.location, machineId: "dev_gone", machineName: "旧电脑", project: "旧项目", projectId: "prj_gone" } };
  vi.spyOn(demo, "threads").mockReturnValue([lost]);
  vi.spyOn(demo, "machines").mockReturnValue(machines);
  const home = buildProjectHomes(machines, [lost]).list.find(h => h.chat)!;
  render(
    <PreferencesProvider>
      <NewThreadScreen source={demo} home={home} desktop onBack={() => {}} onCreated={() => {}} onOpenMachineSettings={() => {}} />
    </PreferencesProvider>,
  );
  expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent("旧项目 的文件夹在 旧电脑 上，那台机器已经不在账号里。");
  write("继续");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  click("new-thread-pick-place");
  fireEvent.keyDown(screen.getByTestId("project-search"), { key: "Enter" });
  await waitFor(() => expect(screen.queryByTestId("new-thread-pick-place")).toBeNull());
});

it("keeps an agent whose sign-in ended, says what to do, and starts nothing with another one", async () => {
  localStorage.setItem("bosun.web.last-model.v1", JSON.stringify({ runtimeId: "claude", model: "opus" }));
  const machines = demo.machines();
  vi.spyOn(demo, "machines").mockReturnValue(machines.map(m => ({
    ...m, runtimes: m.runtimes.map(rt => (rt.id === "claude" ? { ...rt, login: "logged_out" as const } : rt)),
  })));
  open();
  write("看一下测试");
  expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent("Claude Code 在 MacBook Pro 上的登录已失效。在这台机器的终端运行 claude，再输入 /login");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
});

it.each([["claude", "opus"], ["agy", "gemini-3-pro"]] as const)("keeps %s, used last, while the machine cannot tell whether it is signed in", async (id, model) => {
  localStorage.setItem("bosun.web.last-model.v1", JSON.stringify({ runtimeId: id, model }));
  // As a daemon sends it. Claude's row has no field that says that the check failed.
  const models = [{ id: model, label: model, default: true }];
  const row = { id, version: "2.1.48", login: "unknown", accountCount: null, healthy: true, limits: [], models };
  const [unread] = readRuntimeSummaries([row])!;
  const machines = demo.machines().map(m => ({ ...m, runtimes: m.runtimes.map(rt => (rt.id === id ? unread as typeof rt : rt)) }));
  vi.spyOn(demo, "machines").mockReturnValue(machines);
  open();
  write("看一下测试");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent(model);
  expect(await send()).toMatchObject({ runtimeId: id, model });

  const chat = vi.spyOn(demo, "createThread").mockClear();
  await createProjectChat(demo, machines[0]!, { title: "项目" });
  expect(chat).toHaveBeenCalledWith(expect.objectContaining({ role: "project", runtimeId: id, model }));
});
