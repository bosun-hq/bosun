// A draft goes to the machine, agent and model that it was written for, or nowhere.
import { DemoDataSource, type Machine, type RuntimeId } from "@bosun/client-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { App } from "./App.tsx";

let demo: DemoDataSource;
let list: Machine[];
let create: MockInstance<DemoDataSource["createThread"]>;
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const input = () => screen.getByTestId("composer-input");
const write = (text: string) => fireEvent.change(input(), { target: { value: text } });
const note = () => screen.getByTestId("new-thread-machine-note");
const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });

/** The only machine, as every client sees it after a change somewhere else. */
const change = (edit: (machine: Machine) => Machine) => act(() => {
  list = list.map(edit);
  (demo as unknown as { emit(event: { type: "machines" }): void }).emit({ type: "machines" });
});
const disable = (...ids: RuntimeId[]) => change(m => ({ ...m, disabledRuntimes: ids }));
const remember = (runtimeId: RuntimeId, model?: string) =>
  localStorage.setItem("bosun.web.last-model.v1", JSON.stringify({ runtimeId, model: model ?? modelsOf(runtimeId)[0]!.id }));
const modelsOf = (id: RuntimeId) => list[0]!.runtimes.find(rt => rt.id === id)!.models!;
const open = () => {
  render(<App initialSource={demo} />);
  if (screen.queryByTestId("new-thread-btn")) click("new-thread-btn");
};
const attach = () => fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
  target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
});

beforeEach(() => {
  setWidth(1280);
  localStorage.clear();
  sessionStorage.clear();
  demo = new DemoDataSource();
  const machine = demo.machines()[0]!;
  const row = machine.runtimes[0]!;
  const runtime = (id: RuntimeId, models: string[]) => ({
    ...row, id, login: "logged_in" as const, healthy: true, limits: [], models: models.map((model, i) => ({ id: model, label: model, ...(i === 0 ? { default: true } : {}) })),
  });
  list = [{
    ...machine, online: true, disabledRuntimes: [], blockedRuntimes: [],
    runtimes: [runtime("claude", ["opus", "sonnet"]), runtime("codex", ["gpt-a", "gpt-b"]), runtime("agy", ["gemini-a"])],
  }];
  vi.spyOn(demo, "machines").mockImplementation(() => list);
  create = vi.spyOn(demo, "createThread");
});
afterEach(() => {
  cleanup();
  demo.close();
  vi.restoreAllMocks();
});

describe.each([["a desktop", 1280], ["a phone", 390]])("on %s", (_, width) => {
  it.each<[string, RuntimeId[], RuntimeId]>([
    ["Codex, with Claude Code off already", ["claude"], "codex"],
    ["Antigravity, with Claude Code off already", ["claude"], "agy"],
    ["Claude Code", [], "claude"],
    ["Codex", [], "codex"],
    ["Antigravity", [], "agy"],
  ])("sends nothing to another agent when it is turned off: %s", async (_name, before, id) => {
    setWidth(width);
    remember(id);
    disable(...before);
    open();
    write("看一下测试");
    disable(...before, id);
    expect(note()).toHaveTextContent("停用");
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    click("send-btn");
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    await settle();
    expect(create).not.toHaveBeenCalled();
    expect(input()).toHaveValue("看一下测试");

    // It is there again, and nobody has to choose anything.
    disable(...before);
    click("send-btn");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ machineId: list[0]!.id, runtimeId: id, model: modelsOf(id)[0]!.id });
  });
});

it("asks for another choice when the agent left the list, is blocked, or lost its model", async () => {
  remember("codex", "gpt-b");
  open();
  write("看一下测试");
  const full = list[0]!;
  change(m => ({ ...m, runtimes: m.runtimes.filter(rt => rt.id !== "codex") }));
  expect(note()).toHaveTextContent("没有 Codex");
  change(() => ({ ...full, blockedRuntimes: ["codex"] }));
  expect(note()).toHaveTextContent("暂时不能用");
  change(() => ({ ...full, runtimes: full.runtimes.map(rt => (rt.id === "codex" ? { ...rt, models: rt.models!.slice(0, 1) } : rt)) }));
  expect(note()).toHaveTextContent("已经没有模型 gpt-b");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
});

it("goes on while the machine has not said which models there are, and waits while it lists no agent", async () => {
  remember("codex", "gpt-b");
  open();
  write("看一下测试");
  const full = list[0]!;
  change(m => ({ ...m, runtimes: [] }));
  expect(note()).toHaveTextContent("还没有读到");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  change(() => ({ ...full, runtimes: full.runtimes.map(rt => (rt.id === "codex" ? { ...rt, models: [] } : rt)) }));
  click("send-btn");
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(create.mock.calls[0]![0]).toMatchObject({ runtimeId: "codex", model: "gpt-b" });
});

it("sends once, with what the person picks instead", async () => {
  remember("codex");
  open();
  write("看一下测试");
  disable("codex");
  click("model-trigger");
  fireEvent.click(await screen.findByRole("option", { name: /sonnet/ }));
  click("send-btn");
  await waitFor(() => expect(create).toHaveBeenCalled());
  await settle();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]![0]).toMatchObject({ runtimeId: "claude", model: "sonnet", text: "看一下测试" });
});

it("keeps a draft of only a file from another agent", async () => {
  remember("codex");
  open();
  attach();
  await screen.findByText("notes.txt");
  disable("codex");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  fireEvent.keyDown(input(), { key: "Enter" });
  await settle();
  expect(create).not.toHaveBeenCalled();
  expect(screen.getByText("notes.txt")).toBeInTheDocument();
});

it("saves nothing for later with another agent", async () => {
  remember("codex");
  open();
  write("以后再做");
  expect(screen.getByTestId("save-todo-thread")).toBeEnabled();
  disable("codex");
  const save = screen.queryByTestId("save-todo-thread");
  if (save) fireEvent.click(save);
  await settle();
  expect(create).not.toHaveBeenCalled();
});

it("looks at the machine again when the page has not heard of a change yet", async () => {
  remember("codex");
  open();
  write("看一下测试");
  list = list.map(m => ({ ...m, disabledRuntimes: ["codex"] }));
  click("send-btn");
  await settle();
  expect(create).not.toHaveBeenCalled();
  await waitFor(() => expect(input()).toHaveValue("看一下测试"));
});

it("still knows what a draft was for after the page was left, or the app started again", async () => {
  remember("claude");
  open();
  write("看一下测试");
  // Something else was used last since, and the agent of the draft is off.
  remember("codex");
  fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
  expect(screen.queryByTestId("new-thread-screen")).toBeNull();
  disable("claude");
  click("new-thread-btn");
  expect(input()).toHaveValue("看一下测试");
  expect(note()).toHaveTextContent("Claude Code 已在");
  await act(async () => { await new Promise(done => setTimeout(done, 350)); });

  cleanup();
  render(<App initialSource={demo} />);
  click("new-thread-btn");
  await waitFor(() => expect(input()).toHaveValue("看一下测试"));
  expect(note()).toHaveTextContent("Claude Code 已在");
  expect(create).not.toHaveBeenCalled();
});

it("starts an empty page with whatever agent works", () => {
  remember("codex");
  open();
  disable("codex");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("opus");
  expect(screen.queryByTestId("new-thread-machine-note")).toBeNull();
});

it("does not start on a machine whose presence is unknown", () => {
  open();
  write("看一下测试");
  change(m => ({ ...m, presenceUnknown: true }));
  expect(note()).toHaveTextContent("还不知道");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
});

/** A request that ends when the test says so. */
const hold = () => {
  let done!: (id: string) => void;
  let fail!: (reason: Error) => void;
  create.mockReturnValueOnce(new Promise<string>((resolve, reject) => { [done, fail] = [resolve, reject]; }));
  return { done: (id: string) => act(async () => done(id)), fail: () => act(async () => fail(new Error("offline"))) };
};
const leave = () => fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));

it("keeps a request that failed late beside what was written for another agent since", async () => {
  remember("codex");
  open();
  write("先写的");
  const request = hold();
  await act(async () => click("send-btn"));
  leave();
  remember("claude");
  click("new-thread-btn");
  write("后写的");
  await request.fail();
  expect(input()).toHaveValue("后写的");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("opus");
  const other = screen.getByTestId("new-thread-other-draft");
  fireEvent.click(other.querySelector("button")!);
  expect(input()).toHaveValue("先写的");
  expect(screen.getByTestId("model-trigger")).toHaveTextContent("gpt-a");
  // The later one is still there too.
  fireEvent.click(screen.getByTestId("new-thread-other-draft").querySelector("button")!);
  expect(input()).toHaveValue("后写的");
  expect(create).toHaveBeenCalledTimes(1);
});

it("says that a conversation was made after the person left, and opens it only when asked", async () => {
  open();
  write("慢慢建");
  const request = hold();
  await act(async () => click("send-btn"));
  leave();
  const made = demo.threads()[0]!.id;
  await request.done(made);
  expect(screen.queryByTestId("thread-screen")).toBeNull();
  expect(screen.getByText("新会话已建好")).toBeInTheDocument();
  fireEvent.click(screen.getByText("查看"));
  expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", made);
});

it("never gives a draft that was to be read only more than that", async () => {
  remember("claude");
  open();
  write("只看看");
  click("mode-trigger");
  click("mode-option:read_only");
  click("model-trigger");
  click("model-runtime:agy");
  click("model-option:gemini-a");
  expect(note()).toHaveTextContent("不支持只读");
  expect(screen.getByTestId("send-btn")).toBeDisabled();
  fireEvent.keyDown(input(), { key: "Enter" });
  await settle();
  expect(create).not.toHaveBeenCalled();
  if (!screen.queryByTestId("model-runtime:claude")) click("model-trigger");
  click("model-runtime:claude");
  click("model-option:sonnet");
  click("send-btn");
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(create.mock.calls[0]![0]).toMatchObject({ permissionMode: "read_only", runtimeId: "claude" });
});

it("starts a conversation that goes on with its own agent when the default one is off", async () => {
  const send = vi.spyOn(demo, "sendMessage").mockResolvedValue(undefined as never);
  const thread = demo.threads().find(t => t.location.runtimeId === "claude" && t.badge !== "running" && t.waiting.length === 0 && t.role !== "project" && !t.archived && !t.parentThreadId)!;
  render(<App initialSource={demo} />);
  click(`thread-row:${thread.id}`);
  disable("codex");
  write("接着做");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![0]).toBe(thread.id);
  expect(create).not.toHaveBeenCalled();
});

describe("a draft for a project", () => {
  const folder = (name: string) => ({ id: `prj_${name}`, name, path: `/Users/k/${name}` });
  const pick = async (testId: string, name: RegExp) => {
    click(testId);
    await act(async () => { fireEvent.click((await within(await screen.findByRole("dialog")).findAllByRole("button", { name }))[0]!); });
  };
  const comeBack = () => {
    leave();
    expect(screen.queryByTestId("new-thread-screen")).toBeNull();
    click("new-thread-btn");
  };
  /** pm1 is on both machines, and pm2 only on the first. */
  const openTwo = () => {
    const [first] = list;
    list = [{ ...first!, name: "one", projects: [folder("pm1"), folder("pm2")] }, { ...first!, id: "dev_two", name: "two", isLocal: false, projects: [folder("pm1")] }];
    open();
  };
  const blocked = async (project: string) => {
    expect(screen.getByTestId("location-pill")).toHaveTextContent(project);
    expect(screen.getByTestId("send-btn")).toBeDisabled();
    fireEvent.keyDown(input(), { key: "Enter" });
    await settle();
    expect(create).not.toHaveBeenCalled();
  };

  it("keeps it on a machine without it, after the page was left, until another one is picked", async () => {
    openTwo();
    await pick("new-thread-project-btn", /pm2/);
    await pick("new-thread-machine-btn", /two/);
    expect(note()).toHaveTextContent("只在 one 上");
    write("看一下测试");
    await blocked("pm2");
    for (let n = 0; n < 2; n++) {
      comeBack();
      expect(input()).toHaveValue("看一下测试");
      expect(note()).toHaveTextContent("只在 one 上");
      await blocked("pm2");
    }
    // Back on the machine that has it, it can go.
    await pick("new-thread-machine-btn", /one/);
    click("send-btn");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ machineId: list[0]!.id, projectId: "prj_pm2" });
  });

  it("does not take the first project when the page was opened from one that goes away", async () => {
    const thread = demo.threads().find(t => !t.archived && !t.parentThreadId && t.role !== "project")!;
    const row = { ...thread, location: { ...thread.location, machineId: list[0]!.id, project: "pm2", projectId: "prj_pm2", workspaceMode: "main" as const } };
    vi.spyOn(demo, "threads").mockImplementation(() => [row]);
    list = [{ ...list[0]!, name: "one", projects: [folder("pm1"), folder("pm2")] }];
    render(<App initialSource={demo} />);
    click(`thread-row:${row.id}`);
    click("new-thread-btn");
    expect(screen.getByTestId("location-pill")).toHaveTextContent("pm2");
    const all = list;
    change(m => ({ ...m, projects: [folder("pm1")] }));
    expect(note()).toHaveTextContent("已经没有 pm2");
    write("看一下测试");
    await blocked("pm2");
    // It is there again.
    change(() => all[0]!);
    click("send-btn");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ projectId: "prj_pm2" });
  });

  it("does not take the first project when the one that was picked goes away", async () => {
    openTwo();
    await pick("new-thread-project-btn", /pm2/);
    change(m => ({ ...m, projects: m.projects.filter(p => p.id !== "prj_pm2") }));
    write("看一下测试");
    expect(note()).toHaveTextContent("没有 pm2");
    await blocked("pm2");
    comeBack();
    await blocked("pm2");
    await pick("new-thread-machine-btn", /two/);
    await blocked("pm2");
    comeBack();
    await blocked("pm2");
  });
});

it("sends once for clicks in the same instant", async () => {
  open();
  write("只建一个");
  hold();
  const button = screen.getByTestId("send-btn");
  await act(async () => { for (let n = 0; n < 3; n++) button.click(); });
  expect(create).toHaveBeenCalledTimes(1);
});
