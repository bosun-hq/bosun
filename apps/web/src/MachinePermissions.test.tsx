import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type Machine, type TaskPolicyEdit } from "@bosun/client-core";
import { MachinePermissions } from "./components/MachinePermissions.tsx";
import { ThreadServers } from "./components/ThreadServers.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const setup = (change: Partial<Machine> = {}) => {
  const source = new DemoDataSource();
  const machine = { ...source.machines().find(m => m.id === "dev_gpu_box_01")!, ...change };
  return { source, machine };
};
const choose = (testId: string, label: string) => {
  fireEvent.click(screen.getByTestId(testId));
  fireEvent.click(screen.getByRole("option", { name: label }));
};

describe("what a machine allows other machines", () => {
  it("lists a computer that was set up again once, and another one of the same name apart", async () => {
    const { source, machine } = setup();
    const mini = { ...source.machines().find(m => m.id === "dev_macbook_pro")!, name: "mini", isLocal: false };
    delete (mini as Partial<Machine>).usage;
    const list = [machine, { ...mini, id: "dev_old1", online: false }, { ...mini, id: "dev_now2" }, { ...mini, id: "dev_else3" }, { ...machine, id: "dev_before", online: false }];
    source.machines = () => list;
    await source.replaceMachines(new Map([["dev_old1", { by: "dev_now2", sure: true }], ["dev_before", { by: machine.id, sure: true }]]));
    const policy = { ...machine.taskPolicy!, peers: [{ source: "dev_old1", decision: "accept" as const }] };
    render(<MachinePermissions source={source} machine={{ ...machine, taskPolicy: policy }} />);
    const peers = screen.getByTestId("machine-task-peers");
    expect(within(peers).getAllByText(/^mini/).map(el => el.textContent)).toEqual(["mini (now2)", "mini (lse3)"]);
    expect(within(peers).queryByTestId("task-policy-peer:dev_old1")).toBeNull();
    // The rule for the old enrollment does not count for the current one.
    expect(screen.getByTestId("task-policy-peer:dev_now2")).toHaveTextContent("默认");
  });

  it("says each rule in words, and changes and forgets it", async () => {
    const { source, machine } = setup();
    const edits: TaskPolicyEdit[] = [];
    source.setTaskPolicy = async (_, edit) => void edits.push(edit);
    render(<MachinePermissions source={source} machine={machine} />);
    expect(screen.getByTestId("machine-task-peers")).toHaveTextContent("MacBook Pro直接运行它的任务；所有已登记的项目；最高自动");
    choose("task-policy-peer:dev_macbook_pro", "拒绝");
    await waitFor(() => expect(screen.getByTestId("task-policy-cap")).toBeEnabled());
    choose("task-policy-peer:dev_macbook_pro", "默认（先问我）");
    await waitFor(() => expect(screen.getByTestId("task-policy-cap")).toBeEnabled());
    choose("task-policy-cap", "只读");
    await waitFor(() => expect(screen.getByTestId("task-policy-cap")).toBeEnabled());
    choose("task-policy-default", "自动接受");
    await waitFor(() => expect(edits).toEqual([
      { peer: { source: "dev_macbook_pro", decision: "reject" } },
      { peer: { source: "dev_macbook_pro", decision: "default" } },
      { cap: "read_only" },
      { default: { decision: "accept" } },
    ]));
  });

  it("says what happens to the machine's own tasks, when it is known", () => {
    const { source, machine } = setup({ ownTaskDecision: "accept" });
    const page = render(<MachinePermissions source={source} machine={machine} />);
    expect(screen.getByTestId("task-policy-default")).toHaveTextContent("先问我");
    expect(screen.getByTestId("task-policy-own")).toHaveTextContent("直接运行");
    page.rerender(<MachinePermissions source={source} machine={{ ...machine, ownTaskDecision: "ask" }} />);
    expect(screen.getByTestId("task-policy-own")).toHaveTextContent("先问我");
    page.rerender(<MachinePermissions source={source} machine={setup().machine} />);
    expect(screen.queryByTestId("task-policy-own")).not.toBeInTheDocument();
  });

  it("limits the projects one by one", async () => {
    const { source, machine } = setup();
    machine.taskPolicy = { ...machine.taskPolicy!, default: { ...machine.taskPolicy!.default, projects: ["prj_inference"] } };
    const set = vi.spyOn(source, "setTaskPolicy");
    render(<MachinePermissions source={source} machine={machine} />);
    fireEvent.click(screen.getByRole("switch", { name: "允许用“inference-engine”" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(machine.id, { default: { projects: [] } }));
  });

  it("says that an offline machine can't be changed", () => {
    const { source, machine } = setup({ online: false });
    render(<MachinePermissions source={source} machine={machine} phone />);
    expect(screen.getAllByText("“gpu-box-01”不在线，等它上线后才能修改。")).toHaveLength(3);
    for (const control of screen.getAllByRole("switch")) expect(control).toBeDisabled();
    expect(screen.getByTestId("task-policy-default")).toBeDisabled();
  });

  it("shows why a change failed", async () => {
    const { source, machine } = setup();
    source.setDevelopmentPorts = async () => Promise.reject(new Error("规则刚刚改过"));
    render(<MachinePermissions source={source} machine={machine} />);
    fireEvent.click(screen.getByRole("switch", { name: "在线程里列出开发服务" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("规则刚刚改过");
  });

  it("leaves a switch that the environment holds alone, and hides what an older machine lacks", () => {
    const { source, machine } = setup({ developmentPorts: { enabled: true, locked: true } });
    const { rerender } = render(<MachinePermissions source={source} machine={machine} />);
    expect(screen.getByRole("switch", { name: "在线程里列出开发服务" })).toBeDisabled();
    const { taskPolicy: _, developmentPorts: __, ...old } = machine;
    rerender(<MachinePermissions source={source} machine={old} />);
    expect(screen.queryByTestId("machine-task-policy")).toBeNull();
    expect(screen.queryByTestId("machine-development-servers")).toBeNull();
  });
});

describe("the servers of a thread", () => {
  afterEach(() => vi.restoreAllMocks());
  const show = (change: Partial<Machine> = {}, prepare: (source: DemoDataSource) => void = () => {}) => {
    const { source, machine } = setup(change);
    prepare(source);
    const thread = source.thread("thr_kv_cache")!.summary;
    render(<PreferencesProvider><ThreadServers source={source} thread={thread} machine={machine} /></PreferencesProvider>);
    return source;
  };

  /** The row of a server, in the list that the number opens. */
  const server = async () => {
    fireEvent.click(await screen.findByTestId("thread-servers-toggle"));
    return screen.getByTestId("thread-server:6006");
  };

  it("lists each server, with a link that is only offered as what it is", async () => {
    show();
    const row = await server();
    expect(row).toHaveTextContent(":6006tensorboard");
    expect(within(row).getByRole("link", { name: "打开" })).toHaveAttribute("href", "http://localhost:6006");
    expect(screen.getByTestId("thread-servers")).toHaveTextContent("“打开”只在“gpu-box-01”自己的浏览器里有用");
  });

  it("offers no localhost link on a phone", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148");
    show();
    expect(within(await server()).queryByRole("link")).toBeNull();
  });

  it("previews the start page without running it", async () => {
    show();
    fireEvent.click(within(await server()).getByText("预览"));
    const frame = await screen.findByTitle(":6006 的首页");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame.getAttribute("srcdoc")).toContain("script-src 'none'");
  });

  it("says when a page is made by scripts", async () => {
    show({}, source => {
      source.readDevelopmentServer = async () => ({ path: "/", status: 200, html: true, text: "<title>x</title><div id=root></div><script>go()</script>" });
    });
    fireEvent.click(within(await server()).getByText("预览"));
    expect(await screen.findByText("这个页面的内容由脚本生成，这里看不到。")).toBeInTheDocument();
  });

  it("stops a server only after a second click, and only where the machine can", async () => {
    const source = show();
    const stop = vi.spyOn(source, "stopDevelopmentServer");
    const row = await server();
    fireEvent.click(within(row).getByText("停止"));
    expect(stop).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByText("停止"));
    await waitFor(() => expect(screen.queryByTestId("thread-server:6006")).toBeNull());
    expect(screen.getByTestId("thread-server:8000")).toBeInTheDocument();
  });

  it("has no stop on macOS", async () => {
    show({ os: "macOS" });
    expect(within(await server()).queryByText("停止")).toBeNull();
  });

  it("asks nothing while the machine has it turned off", () => {
    let asked = false;
    show({ developmentPorts: { enabled: false } }, source => {
      source.developmentServers = async () => ((asked = true), []);
    });
    expect(screen.queryByTestId("thread-servers-toggle")).toBeNull();
    expect(asked).toBe(false);
  });
});
