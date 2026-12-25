import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { buildProjectHomes, DemoDataSource, type Machine } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { App } from "./App.tsx";
import { AddRepositoryDialog } from "./components/AddRepositoryDialog.tsx";
import { NewProjectDialog } from "./components/NewProjectDialog.tsx";

const BOSUN = "remote:github.com/bosun-hq/bosun";
const MAC = "dev_macbook_pro";
const GPU = "dev_gpu_box_01";
const ARM = "dev_build_arm_02";

let demo: DemoDataSource;
beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
  demo = new DemoDataSource();
});
afterEach(() => {
  cleanup();
  demo.close();
});

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const choose = (select: string, option: string | RegExp) => {
  click(select);
  fireEvent.click(screen.getByRole("option", { name: option }));
};
/** Changes machines the way a data source does: with new objects and an event. */
function changeMachine(id: string, over: Partial<Machine>) {
  const own = demo as unknown as { machinesList: Machine[]; emit(e: { type: "machines" }): void };
  act(() => {
    own.machinesList = own.machinesList.map(m => (m.id === id ? { ...m, ...over } : m));
    own.emit({ type: "machines" });
  });
}

describe("adding a repository", () => {
  const open = (props: Partial<React.ComponentProps<typeof AddRepositoryDialog>> = {}) => {
    const calls = { onClose: vi.fn(), onAdded: vi.fn() };
    render(<AddRepositoryDialog source={demo} machineId={MAC} {...calls} {...props} />);
    return calls;
  };

  it("registers a folder the user walked to, and shows it in the new project", async () => {
    render(<NewProjectDialog source={demo} homes={buildProjectHomes(demo.machines(), demo.threads())} onClose={vi.fn()} onOpenProject={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByTestId("new-project-name"), { target: { value: "试验" } });
    choose("new-project-add", "添加仓库…");
    // The home folder itself cannot be a project.
    fireEvent.click(await screen.findByTestId("folder:work"));
    expect(await screen.findByTestId("folder:playground")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("folder:playground"));
    await waitFor(() => expect(screen.getByTestId("folder-path")).toHaveTextContent("主目录 / work / playground"));
    click("add-repository-submit");
    expect(await screen.findByTestId("new-project-folder")).toHaveTextContent("playground");
    expect(screen.queryByTestId("add-repository-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("new-project-name")).toHaveValue("试验");
  });

  it("registers a directory the machine found, and marks one without a remote", async () => {
    const { onAdded } = open();
    expect(screen.getByTestId("discovered:bosun-site")).toHaveTextContent("github.com/bosun-hq/bosun-site");
    expect(screen.getByTestId("discovered:notes")).toHaveTextContent("只在这台机器上");
    expect(screen.getByTestId("add-repository-submit")).toBeDisabled();
    click("discovered:notes");
    click("add-repository-submit");
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(MAC, expect.stringMatching(/^prj_/)));
  });

  it("opens the same folder again when the machine forgot the page", async () => {
    const { onAdded } = open();
    fireEvent.click(await screen.findByTestId("folder:work"));
    await screen.findByTestId("folder:playground");
    const add = vi.spyOn(demo, "addFolder").mockRejectedValueOnce(new ProtocolError("unknown_candidate", ""));
    click("add-repository-submit");
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(add.mock.calls[1]![1]).not.toBe(add.mock.calls[0]![1]);
  });

  it("clones a repository that another machine has, and offers ssh when the machine has no access", async () => {
    const { onAdded } = open({ machineId: GPU });
    click("add-repository-way:clone");
    choose("add-repository-known", "github.com/bosun-hq/bosun");
    expect(screen.getByTestId("add-repository-address")).toHaveValue("https://github.com/bosun-hq/bosun.git");
    await screen.findByTestId("folder:work");
    const clone = vi.spyOn(demo, "cloneProject").mockRejectedValueOnce(new ProtocolError("auth_required", ""));
    click("add-repository-submit");
    fireEvent.click(await screen.findByRole("button", { name: "改用 SSH 地址" }));
    click("add-repository-submit");
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(clone.mock.calls[1]![1]).toMatchObject({ remote: "ssh://git@github.com/bosun-hq/bosun.git", name: "bosun" });
    const home = buildProjectHomes(demo.machines(), demo.threads()).byKey.get(BOSUN)!;
    expect(home.members.map(m => m.machineId).sort()).toEqual([ARM, GPU, MAC].sort());
  });

  it("adds the folder that was picked in the system's chooser, only on this computer", async () => {
    const choose = vi.fn<(machineId: string) => Promise<string | undefined>>();
    Object.assign(demo, { chooseLocalFolder: choose });
    changeMachine(MAC, { isLocal: true });
    const { onAdded } = open();
    // Nothing happens when the person closes the chooser.
    choose.mockResolvedValueOnce(undefined);
    click("choose-local-folder");
    await waitFor(() => expect(screen.getByTestId("choose-local-folder")).toBeEnabled());
    expect(onAdded).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    choose.mockRejectedValueOnce(new ProtocolError("too_broad", ""));
    click("choose-local-folder");
    expect(await screen.findByRole("alert")).toHaveTextContent("根目录和主目录不能作为项目。");
    const known = demo.machines().find(m => m.id === MAC)!.projects[0]!.id;
    choose.mockResolvedValueOnce(known);
    click("choose-local-folder");
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(MAC, known));
    cleanup();
    open({ machineId: GPU });
    expect(screen.queryByTestId("choose-local-folder")).not.toBeInTheDocument();
  });

  it("walks folders from the search field with the keyboard", async () => {
    const { onAdded } = open();
    await screen.findByTestId("folder:work");
    const search = screen.getByTestId("folder-search");
    fireEvent.change(search, { target: { value: "没有这个" } });
    expect(screen.getByText("没有匹配项")).toBeInTheDocument();
    click("folder-search-clear");
    fireEvent.change(search, { target: { value: "WOR" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await screen.findByTestId("folder:playground");
    expect(search).toHaveValue("");
    fireEvent.keyDown(search, { key: "Backspace" });
    await screen.findByTestId("folder:work");
    fireEvent.change(search, { target: { value: "work" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await screen.findByTestId("folder:playground");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.querySelector("[data-highlight]")).toHaveAttribute("data-row", "0");
    await waitFor(() => expect(screen.getByTestId("add-repository-submit")).toBeEnabled());
    fireEvent.keyDown(search, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
  });

  it("tells found folders with one name apart, and adds one from its place in the list", async () => {
    const machine = demo.machines().find(m => m.id === MAC)!;
    const base = machine.discovered![0]!;
    changeMachine(MAC, {
      discovered: [
        { ...base, candidate: "a".repeat(24), name: "playground", path: "~/work/playground" },
        { ...base, candidate: "b".repeat(24), name: "playground", path: "~/old/playground" },
      ],
    });
    const { onAdded } = open();
    expect(screen.getByText("~/old/playground")).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId("folder:work"));
    const add = vi.spyOn(demo, "addDiscovered");
    fireEvent.click(await screen.findByTestId("folder-add:playground"));
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(add).toHaveBeenCalledWith(MAC, "a".repeat(24));
  });

  it("does not accept an address with a password", async () => {
    open();
    click("add-repository-way:clone");
    await screen.findByTestId("folder:work");
    fireEvent.change(screen.getByTestId("add-repository-address"), { target: { value: "https://me:pw@github.com/a/b.git" } });
    expect(screen.getByTestId("add-repository-submit")).toBeDisabled();
  });

  it("offers no clone on a machine that cannot do it", () => {
    changeMachine(MAC, { supportsProjectClone: false });
    open();
    expect(screen.queryByTestId("add-repository-way")).not.toBeInTheDocument();
  });
});

describe("a project on several machines", () => {
  it("lists where the repository is and clones it where it is missing", async () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    click("project-tab:context");
    expect(screen.getByTestId(`project-machine:${MAC}`)).toHaveTextContent("已有仓库");
    expect(screen.getByTestId(`project-machine:${ARM}`)).toHaveTextContent("已有仓库 · 离线，最后同步 18 分钟前");
    expect(screen.getByTestId(`project-machine:${GPU}`)).toHaveTextContent("没有这个仓库");
    click(`project-clone:${GPU}`);
    await screen.findByTestId("folder:work");
    click("add-repository-submit");
    await waitFor(() => expect(screen.getByTestId(`project-machine:${GPU}`)).toHaveTextContent("已有仓库"));
    expect(screen.queryByTestId("add-repository-dialog")).not.toBeInTheDocument();
  });

  it("starts a Thread on a machine that has the repository, and offers a clone on one that has not", async () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    click("project-tab:tasks");
    click("project-new-thread");
    const machine = screen.getByTestId("new-thread-machine-btn");
    expect(machine).toHaveTextContent("MacBook Pro");
    const pick = (name: string) => {
      fireEvent.click(machine);
      fireEvent.click(within(screen.getByRole("dialog", { name: "选择机器" })).getByText(name));
    };
    pick("build-arm-02");
    expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent("build-arm-02 离线");
    pick("gpu-box-01");
    expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent("gpu-box-01 上还没有这个仓库");
    click("new-thread-add-repository");
    await screen.findByTestId("folder:work");
    click("add-repository-submit");
    await waitFor(() => expect(screen.queryByTestId("new-thread-machine-note")).not.toBeInTheDocument());
    expect(machine).toHaveTextContent("gpu-box-01");
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("bosun");
  });
});

describe("a Thread started outside a project's page", () => {
  const pick = (name: string) => {
    click("new-thread-machine-btn");
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择机器" })).getByText(name));
  };

  it("starts in the project that was on screen and keeps it on a machine that has other repositories", () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("bosun");
    pick("gpu-box-01");
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("bosun");
    expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent("gpu-box-01 上还没有这个仓库");
    expect(screen.getByTestId("new-thread-add-repository")).toHaveTextContent("克隆到这台机器");

    // Another repository of that machine can still be chosen.
    const other = demo.machines().find(m => m.id === GPU)!.projects[0]!;
    click("new-thread-project-btn");
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择项目" })).getByText(other.name));
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent(other.name);
    expect(screen.queryByTestId("new-thread-machine-note")).not.toBeInTheDocument();
  });

  it("takes the project on screen with the shortcut too, also after another one was chosen", () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    click("thread-row:thr_kv_cache");
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent("inference-engine");
  });

  it("does not send a draft to another repository when the machine goes away", async () => {
    // Without a project on screen, the machine is only a guess.
    demo.threads = () => [];
    render(<App initialSource={demo} />);
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    const machine = screen.getByTestId("new-thread-machine-btn").textContent;
    const project = screen.getByTestId("new-thread-project-btn").textContent;
    const { id, name, projects } = demo.machines().find(m => machine!.includes(m.name))!;
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "改一下登录" } });
    changeMachine(id, { online: false });
    expect(screen.getByTestId("new-thread-machine-btn")).toHaveTextContent(name);
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent(project!);
    expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent(`${name} 离线，上线后才能开始`);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

    changeMachine(id, { online: true, projects: projects.slice(1).concat({ ...projects[0]!, id: "prj_new", name: "别的仓库" }) });
    expect(screen.getByTestId("new-thread-project-btn")).toHaveTextContent(project!);
    expect(screen.getByTestId("new-thread-machine-note")).toHaveTextContent(`${name} 上已经没有 ${project}`);
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("opens the thread that exists although its first message failed, with the text and the picture in its composer", async () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    let created = "";
    vi.spyOn(demo, "createThread").mockImplementationOnce(async input => {
      created = await DemoDataSource.prototype.createThread.call(demo, { ...input, text: "", attachments: [] });
      throw Object.assign(new Error("线程已经建好，但消息没有发出去。"), { threadId: created });
    });
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "改一下登录" } });
    fireEvent.paste(screen.getByTestId("composer-input"), {
      clipboardData: { files: [new File(["p"], "login.png", { type: "image/png" })], getData: () => "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", created));
    expect(screen.getByTestId("composer-input")).toHaveValue("改一下登录");
    expect(screen.getByTestId("attachment-chip:login.png")).toBeInTheDocument();
    expect(screen.getByTestId("subtask-unavailable-notice")).toHaveTextContent("线程已经建好，但消息没有发出去。");
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(screen.getByTestId("composer-input")).toHaveValue("");
  });
});

describe("a machine that is offline", () => {
  it("says so on its Threads and in the chat, and keeps messages waiting", async () => {
    render(<App initialSource={demo} />);
    click(`project-row:${BOSUN}`);
    expect(screen.queryByTestId("machine-offline")).not.toBeInTheDocument();
    demo.threads().find(t => t.id === "thr_web_push")!.localChanges = true;
    changeMachine(MAC, { online: false, lastSeenAt: Date.now() - 5 * 60_000 });
    expect(screen.getByTestId("machine-offline")).toHaveTextContent("机器离线 · 最后同步 5 分钟前");
    expect(screen.getByTestId("machine-offline")).not.toHaveTextContent("改动还在");

    await act(() => demo.sendMessage("thr_bosun_main", "明天继续"));
    expect(screen.getByTestId("waiting-message")).toHaveTextContent("明天继续等 MacBook Pro 上线");

    click("task-asks:thr_web_push");
    expect(screen.getByTestId("task-offline:thr_web_push")).toHaveTextContent("机器离线 · 最后同步 5 分钟前 · 改动还在那台机器上");
  });
});
