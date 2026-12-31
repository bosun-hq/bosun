import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  buildProjectHomes,
  DemoDataSource,
  type ApprovalItem,
  type BosunDataSource,
  type DataEvent,
  type ProjectDecision,
  type ThreadSnapshot,
  type TimelineItem,
  type WorkTaskRequest,
  taskCode,
} from "@bosun/client-core";
import { App } from "./App.tsx";
import { groupDispatched } from "./components/DispatchedTasks.tsx";
import { NewProjectDialog } from "./components/NewProjectDialog.tsx";
import { TaskOrchestratorModal } from "./components/TaskOrchestratorModal.tsx";
import { TaskRequestRow } from "./components/TaskRequestRow.tsx";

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
    // The pinned project comes first.
    const groups = screen.getAllByTestId(/^thread-group:/);
    expect(groups[0]).toHaveAttribute("data-testid", `thread-group:${BOSUN}`);
    expect(within(groups[0]!).getByTestId(`project-row:${BOSUN}`)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-beside-hide"));
    const tabs = screen.getByTestId("project-tabs");
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_bosun_main");
    fireEvent.click(within(tabs).getByTestId("project-tab:tasks"));
    expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("project-screen")).queryByTestId("project-tabs")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-row:thr_web_push")).toBeInTheDocument();
    expect(screen.queryByTestId("task-row:thr_kv_cache")).not.toBeInTheDocument();
  });

  it.each(["plans", "schedules", "browser"].flatMap(tool => [[tool, "answers"], [tool, "is offline"]] as const))(
    "asks the machines once while %s is open and the machine %s",
    async (tool, machine) => {
      setWidth(1440);
      let asked = 0;
      // Every answer and every refusal changes something on the page.
      const ask = async () => {
        if (++asked > 50) return;
        await Promise.resolve();
        act(() => { (demo as unknown as { emit(event: DataEvent): void }).emit({ type: "automation" }); });
        if (machine === "is offline") throw new Error("target_offline");
      };
      Object.assign(demo, { refreshAutomation: ask, refreshWakeJobs: ask });
      render(<App initialSource={demo} />);
      fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
      fireEvent.click(screen.getByTestId("project-beside-hide"));
      asked = 0;
      fireEvent.click(within(screen.getByTestId("project-tabs")).getByTestId(`project-tab:${tool}`));
      await act(() => new Promise(resolve => setTimeout(resolve, 200)));
      expect(asked).toBeGreaterThan(0);
      expect(asked).toBeLessThanOrEqual(3);
    },
  );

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

describe("the desktop sidebar", () => {
  afterEach(() => window.localStorage.removeItem("bosun.sidebar.groupBy"));

  it("groups sessions by project with their machines, and remembers another choice", () => {
    setWidth(1440);
    const first = render(<App initialSource={demo} />);
    const group = screen.getByTestId(`thread-group:${BOSUN}`);
    expect(within(group).getByTestId(`group:${BOSUN}`)).toHaveTextContent(/Bosun.*台机器|Mac/i);
    expect(within(group).getAllByTestId(/^thread-row:/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("sidebar-filter-options"));
    fireEvent.click(screen.getByTestId("sidebar-group-mode:machine"));
    first.unmount();

    render(<App initialSource={demo} />);
    expect(screen.getAllByTestId(/^thread-group:machine:/).length).toBeGreaterThan(0);
    // Projects stay reachable in the other groupings.
    expect(within(screen.getByTestId("sidebar-projects")).getByTestId(`project-row:${BOSUN}`)).toBeInTheDocument();
  });

  it("offers a new project when there is none", () => {
    setWidth(1440);
    const empty = Object.assign(Object.create(Object.getPrototypeOf(demo)), demo, { threads: () => [], machines: () => [] });
    render(<App initialSource={empty} />);
    fireEvent.click(screen.getByTestId("sidebar-new-project-row"));
    expect(screen.getByRole("dialog")).toHaveTextContent("新建项目");
  });
});

describe("the list beside the main chat", () => {
  const list = () => screen.getByTestId("project-screen");
  const openProject = (width = 1440) => {
    setWidth(width);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
  };

  it("shows both on a wide screen, and one at a time where they do not fit", () => {
    openProject();
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_bosun_main");
    fireEvent.click(within(list()).getByTestId("project-tab:context"));
    expect(within(list()).getByTestId("project-context")).toBeInTheDocument();
    expect(screen.getByTestId("thread-screen")).toBeInTheDocument();
    act(() => setWidth(1100));
    expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument();
    expect(screen.getByTestId("project-context")).toBeInTheDocument();
    expect(screen.queryByTestId("project-beside-show")).not.toBeInTheDocument();
  });

  it("remembers that the user hid it, and which groups are closed", () => {
    openProject();
    fireEvent.click(within(list()).getByTestId("task-group-needs_you-toggle"));
    expect(within(list()).queryByTestId("task-row:thr_web_push")).not.toBeInTheDocument();
    const chat = screen.getByTestId("thread-screen");
    fireEvent.click(screen.getByTestId("project-beside-hide"));
    // The chat does not start over.
    expect(screen.getByTestId("thread-screen")).toBe(chat);
    cleanup();
    openProject();
    expect(screen.queryByTestId("project-screen")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-beside-show"));
    expect(within(list()).getByTestId("task-group-needs_you-toggle")).toHaveAttribute("aria-expanded", "false");
  });

  it("finds a task by number, title or pull request, also in a closed group", () => {
    openProject();
    const search = (value: string) => fireEvent.change(screen.getByTestId("tasks-search"), { target: { value } });
    const code = screen.getByTestId("task-code:thr_web_push").textContent!;
    for (const text of [code.toLowerCase(), "web 管线", "#412"]) {
      search(text);
      expect(within(list()).getByTestId("task-row:thr_web_push")).toBeInTheDocument();
      expect(within(list()).queryByTestId("task-row:thr_mobile_safe_area")).not.toBeInTheDocument();
    }
    search("cors");
    expect(within(list()).getByTestId("task-row:itm_sub_2")).toBeInTheDocument();
    search("没有这个");
    expect(within(list()).getByTestId("project-search-results")).toHaveTextContent("没有找到");
  });

  it("lists what threads contain under the ones it names, within the filters", () => {
    openProject();
    fireEvent.change(screen.getByTestId("tasks-search"), { target: { value: "推送" } });
    expect(within(list()).getByTestId("task-row:thr_web_push")).toBeInTheDocument();
    expect(within(list()).queryByTestId("project-search-hit:title:thr_web_push")).not.toBeInTheDocument();
    expect(within(list()).getAllByTestId(/^project-search-hit:thr_web_push:/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("tasks-filter"));
    fireEvent.click(screen.getByRole("option", { name: /^待做/ }));
    expect(within(list()).getByTestId("ticket:tkt_demo_quiet_hours")).toBeInTheDocument();
    expect(within(list()).queryByTestId(/^project-search-hit:/)).not.toBeInTheDocument();
  });

  it("keeps the number of a ticket when it starts", async () => {
    openProject();
    const ticket = within(list()).getByTestId("ticket:tkt_demo_quiet_hours");
    const code = taskCode("tkt_demo_quiet_hours");
    expect(ticket).toHaveTextContent(code);
    fireEvent.click(within(ticket).getByTestId("ticket-start:tkt_demo_quiet_hours"));
    await waitFor(() => expect(demo.threads().some(t => t.ticketId === "tkt_demo_quiet_hours")).toBe(true));
    const started = demo.threads().find(t => t.ticketId === "tkt_demo_quiet_hours")!;
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    expect(await within(list()).findByTestId(`task-code:${started.id}`)).toHaveTextContent(code);
  });
});

describe("project context", () => {
  const openContext = () => {
    setWidth(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:context"));
  };
  const current = () => demo.threads().find(t => t.id === "thr_bosun_main")!.projectContext!;
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it("saves the goal, a new decision and a removed one together", async () => {
    openContext();
    expect(screen.queryByTestId("project-context-save")).not.toBeInTheDocument();
    type("project-context-goal", "新目标");
    fireEvent.click(screen.getByTestId("project-decision-add"));
    type("project-decision-input", "缓存用 Redis");
    fireEvent.click(within(screen.getByTestId("project-decision:dec_tabs")).getByRole("button", { name: /删除决定/ }));
    fireEvent.click(screen.getByTestId("project-context-save"));
    await waitFor(() => expect(current().rev).toBe(5));
    expect(current().goal).toBe("新目标");
    expect(current().decisions.map(d => d.text)).toEqual(["推送内容只带事件类型，正文由客户端解密后显示。", "缓存用 Redis"]);
    await waitFor(() => expect(screen.queryByTestId("project-context-save")).not.toBeInTheDocument());
  });

  it("keeps what an agent recorded while the user was typing", async () => {
    openContext();
    type("project-context-rules", "先写测试");
    const before = current();
    await act(() => demo.setProjectContext("thr_bosun_main", { ...before, decisions: [...before.decisions, { id: "dec_new", text: "由 Agent 记下", ts: 1 }] }));
    fireEvent.click(screen.getByTestId("project-context-save"));
    await waitFor(() => expect(current().rules).toBe("先写测试"));
    expect(current().decisions.map(d => d.id)).toContain("dec_new");
  });

  it("keeps the edit and says so when the save was based on an old version", async () => {
    openContext();
    type("project-context-goal", "我的目标");
    vi.spyOn(demo, "setProjectContext").mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "conflict" }));
    fireEvent.click(screen.getByTestId("project-context-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("刚在别处改过");
    expect(screen.getByTestId("project-context-goal")).toHaveValue("我的目标");
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    expect(screen.getByTestId("project-context-goal")).toHaveValue(current().goal);
  });

  it("starts a Thread in the project and lists it there", async () => {
    openContext();
    const create = vi.spyOn(demo, "createThread");
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("project-new-thread"));
    type("composer-input", "修好登录按钮\n在小屏上被挡住了");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ home: "thr_bosun_main", title: "修好登录按钮" });
  });

  const saveElsewhere = (change: (d: ProjectDecision) => ProjectDecision | null) =>
    act(() => demo.setProjectContext("thr_bosun_main", { ...current(), decisions: current().decisions.flatMap(d => change(d) ?? []) }));
  const editTabs = (text: string) => {
    fireEvent.click(within(screen.getByTestId("project-decision:dec_tabs")).getByRole("button", { name: /修改决定/ }));
    type("project-decision-input", text);
  };

  it("says so when an edited decision changed elsewhere", async () => {
    openContext();
    editTabs("我的版本");
    const row = screen.getByTestId("project-decision:dec_tabs");
    expect(within(row).queryByRole("status")).not.toBeInTheDocument();
    await saveElsewhere(d => (d.id === "dec_tabs" ? { ...d, text: "别处的版本" } : d));
    expect(within(row).getByRole("status")).toHaveTextContent("保存后会以你写的为准");
    fireEvent.click(screen.getByTestId("project-context-save"));
    await waitFor(() => expect(current().decisions.find(d => d.id === "dec_tabs")?.text).toBe("我的版本"));
  });

  it("shows a removed decision again when it changed elsewhere", async () => {
    openContext();
    fireEvent.click(within(screen.getByTestId("project-decision:dec_tabs")).getByRole("button", { name: /删除决定/ }));
    expect(screen.queryByTestId("project-decision:dec_tabs")).not.toBeInTheDocument();
    await saveElsewhere(d => (d.id === "dec_tabs" ? { ...d, text: "别处的版本" } : d));
    expect(screen.getByTestId("project-decision:dec_tabs")).toHaveTextContent("别处的版本");
    expect(screen.getByTestId("project-decision:dec_tabs")).toHaveTextContent("保存后会删除");
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
  });

  it("keeps an edit to a decision that was deleted elsewhere", async () => {
    openContext();
    editTabs("我的版本");
    await saveElsewhere(d => (d.id === "dec_tabs" ? null : d));
    expect(screen.getByTestId("project-decision-input")).toHaveValue("我的版本");
    expect(screen.getByTestId("project-decision:dec_tabs")).toHaveTextContent("刚在别处删除");
    fireEvent.click(screen.getByTestId("project-context-save"));
    await waitFor(() => expect(current().decisions.map(d => d.text)).toContain("我的版本"));
  });

  it("keeps an edit for a machine that is offline, and lets the person settle a conflict", async () => {
    const chat = () => demo.threads().find(t => t.id === "thr_bosun_main")!;
    const machine = demo.machines().find(m => m.id === chat().location.machineId)!;
    machine.online = false;
    openContext();
    type("project-context-goal", "离线写的目标");
    expect(screen.getByTestId("project-context-save")).toHaveTextContent("上线后保存");
    fireEvent.click(screen.getByTestId("project-context-save"));
    expect(await screen.findByTestId("project-context-waiting")).toHaveTextContent(`等 ${machine.name} 上线后保存`);
    expect(screen.getByTestId("project-context-goal")).toHaveValue("离线写的目标");
    expect(current().goal).not.toBe("离线写的目标");

    // Another device wrote the goal at the same time.
    const { goal } = current();
    act(() => {
      const inner = demo as unknown as { threadsMap: Map<string, ThreadSnapshot>; emit: (event: DataEvent) => void };
      inner.threadsMap.get("thr_bosun_main")!.summary.contextEdits!.push({ dev: "dev_b", at: Date.now() * 2, goal: { from: goal, to: "另一台的目标" } });
      inner.emit({ type: "threads" });
    });
    const conflict = screen.getByRole("group", { name: "没有保存的修改" });
    expect(conflict).toHaveTextContent("另一台的目标");
    fireEvent.click(within(conflict).getByRole("button", { name: "改用这一份" }));
    expect(screen.getByTestId("project-context-goal")).toHaveValue("另一台的目标");
    expect(conflict).not.toBeInTheDocument();
    machine.online = true;
    fireEvent.click(screen.getByTestId("project-context-save"));
    await waitFor(() => expect(current().goal).toBe("另一台的目标"));
    expect(current().conflicts).toBeUndefined();
    expect(screen.queryByTestId("project-context-waiting")).not.toBeInTheDocument();
  });

  it("lists an added decision once when the save that looked failed had arrived", async () => {
    openContext();
    fireEvent.click(screen.getByTestId("project-decision-add"));
    type("project-decision-input", "缓存用 Redis");
    const save = demo.setProjectContext.bind(demo);
    vi.spyOn(demo, "setProjectContext").mockImplementationOnce(async (id, context) => {
      await save(id, context);
      throw new Error("没有收到回复");
    });
    fireEvent.click(screen.getByTestId("project-context-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("没有收到回复");
    const id = current().decisions.at(-1)!.id;
    expect(screen.getAllByTestId(`project-decision:${id}`)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    expect(current().decisions.filter(d => d.id === id)).toHaveLength(1);
  });
});

/** Like a live session: `thread()` returns one object, whose items change in place. */
function liveThread(id: string) {
  const inner = demo as unknown as { threadsMap: Map<string, ThreadSnapshot>; emit: (event: DataEvent) => void };
  const live = inner.threadsMap.get(id)!;
  const thread = demo.thread.bind(demo);
  demo.thread = asked => (asked === id ? live : thread(asked));
  return {
    items: live.items,
    summary: live.summary,
    change: (apply: () => void) =>
      act(() => {
        apply();
        inner.emit({ type: "thread", threadId: id });
      }),
  };
}

describe("a live main chat", () => {
  const openChat = (width: number) => {
    setWidth(width);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
  };

  it("shows a subtask that arrives in the open chat", () => {
    const live = liveThread("thr_bosun_main");
    openChat(1440);
    const template = live.items.find(i => i.kind === "subtask")!;
    live.change(() => {
      live.items.push(
        { kind: "user", id: "u_new", md: "再派一个", ts: Date.now(), from: "这台设备" } as TimelineItem,
        { ...template, id: "sub_new", title: "刚派出的任务" } as TimelineItem,
      );
    });
    expect(within(screen.getByTestId("thread-screen")).getByText("刚派出的任务")).toBeInTheDocument();
  });

  it.each([1440, 375])("follows a growing answer at a width of %i, unless the user scrolled up", width => {
    let height = 1000;
    const scrollHeight = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
    try {
      const live = liveThread("thr_bosun_main");
      openChat(width);
      const list = screen.getByTestId("thread-screen").querySelector<HTMLElement>(".scroll-body")!;
      expect(list.scrollTop).toBe(1000);
      const answer = { kind: "assistant", id: "a_new", md: "第一", ts: Date.now() } as Extract<TimelineItem, { kind: "assistant" }>;
      height = 1200;
      live.change(() => live.items.push(answer));
      expect(list.scrollTop).toBe(1200);
      height = 1400;
      live.change(() => {
        answer.md += "句话";
      });
      expect(list.scrollTop).toBe(1400);

      list.scrollTop = 100;
      fireEvent.scroll(list);
      height = 1600;
      live.change(() => {
        answer.md += "，还有";
      });
      expect(list.scrollTop).toBe(100);
      fireEvent.click(screen.getByTestId("to-newest"));
      expect(list.scrollTop).toBe(1600);
      expect(screen.queryByTestId("to-newest")).not.toBeInTheDocument();
    } finally {
      scrollHeight.mockRestore();
    }
  });
});

describe("back to the newest message", () => {
  const FRAME = 16;
  /** A view of 500 over 3000, where time only passes in `frames`. */
  const open = () => {
    let now = 0;
    let height = 3000;
    const queue = new Map<number, FrameRequestCallback>();
    let ids = 0;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => 500);
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => (queue.set(++ids, run), ids));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => void queue.delete(id));
    const live = liveThread("thr_bosun_main");
    setWidth(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    const list = screen.getByTestId("thread-screen").querySelector<HTMLElement>(".scroll-body")!;
    fireEvent.scroll(list);
    list.scrollTop = 2000;
    fireEvent.scroll(list);
    const frames = (count: number) => Array.from({ length: count }, () => act(() => {
      now += FRAME;
      const due = [...queue.values()];
      queue.clear();
      for (const run of due) run(now);
      fireEvent.scroll(list);
    })).map(() => list.scrollTop);
    return { list, live, frames, grow: (to: number) => live.change(() => { height = to; }) };
  };
  afterEach(() => {
    window.localStorage.removeItem("bosun.web.ui-prefs.v1");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("glides there, also when an answer grows on the way", () => {
    const { list, frames, grow } = open();
    fireEvent.click(screen.getByTestId("to-newest"));
    expect(list.scrollTop).toBe(2000);
    frames(6);
    expect(list.scrollTop).toBeGreaterThan(2000);
    expect(list.scrollTop).toBeLessThan(2500);
    const before = list.scrollTop;
    grow(3100);
    expect(list.scrollTop).toBe(before);
    frames(40);
    // The test page does not stop at its end: 3100 is what the view asks for once it is there.
    expect(list.scrollTop).toBe(3100);
    expect(screen.queryByTestId("to-newest")).not.toBeInTheDocument();
  });

  it.each(["queue", "steer"])("goes there for a message that is sent while an answer is written (%s)", async duringRun => {
    window.localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ duringRun }));
    const { list, live, frames, grow } = open();
    live.change(() => { live.summary.running = true; });
    expect(screen.getByTestId("to-newest")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "再看一下" } });
    fireEvent.click(screen.getByTestId(`${duringRun}-btn`));
    frames(6);
    expect(list.scrollTop).toBeGreaterThan(2000);
    grow(3200);
    frames(40);
    expect(list.scrollTop).toBe(3200);
    expect(screen.queryByTestId("to-newest")).not.toBeInTheDocument();
  });

  it("stops where it is when the user scrolls on the way", () => {
    const { list, frames, grow } = open();
    fireEvent.click(screen.getByTestId("to-newest"));
    frames(4);
    const at = list.scrollTop;
    fireEvent.wheel(list);
    grow(3100);
    frames(40);
    expect(list.scrollTop).toBe(at);
    expect(screen.getByTestId("to-newest")).toBeInTheDocument();
  });

  it("goes there at once for who wants no motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({ matches: query.includes("reduced-motion"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const { list } = open();
    fireEvent.click(screen.getByTestId("to-newest"));
    expect(list.scrollTop).toBe(3000);
  });
});

describe("drafts of a project", () => {
  const INFERENCE = "project:inference-engine";
  const input = () => screen.getByTestId("composer-input");
  const write = (text: string) => fireEvent.change(input(), { target: { value: text } });
  const openInference = (width = 1440) => {
    setWidth(width);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${INFERENCE}`));
    expect(screen.getByTestId("project-start")).toBeInTheDocument();
  };
  const startElsewhere = () =>
    demo.createThread({
      machineId: "dev_gpu_box_01",
      projectId: "prj_inference",
      workspaceMode: "main",
      runtimeId: "claude",
      role: "project",
      permissionMode: "auto_edit",
      title: "inference-engine",
      text: "",
    });

  it("keeps what was typed on the start page while the user looks elsewhere", () => {
    openInference();
    write("先看内存");
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    expect(input()).toHaveValue("");
    fireEvent.click(screen.getByTestId(`project-row:${INFERENCE}`));
    expect(input()).toHaveValue("先看内存");
  });

  it("goes back from a new Thread to the list and keeps its text", () => {
    setWidth(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("project-new-thread"));
    write("修好登录按钮");
    fireEvent.click(screen.getByTestId("new-thread-back"));
    expect(screen.getByTestId("task-row:thr_web_push")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-new-thread"));
    expect(input()).toHaveValue("修好登录按钮");
  });

  it.each([1440, 375])("opens the chat that another device started, with the text, at a width of %i", async width => {
    openInference(width);
    write("先看内存");
    const id = await act(startElsewhere);
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", id);
    expect(input()).toHaveValue("先看内存");
    expect(screen.getByTestId("subtask-unavailable-notice")).toHaveTextContent("已经在别处开始了对话");
  });

  it("sends a failed first message again into the same chat", async () => {
    openInference();
    const create = vi.spyOn(demo, "createThread").mockImplementationOnce(async created => {
      await DemoDataSource.prototype.createThread.call(demo, { ...created, text: "", attachments: [] });
      await new Promise(resolve => setTimeout(resolve, 20));
      // The chat exists while its first message is on the way, and the page waits for how that ends.
      expect(screen.getByTestId("project-start")).toBeInTheDocument();
      throw new Error("中继断开");
    });
    const send = vi.spyOn(demo, "sendMessage");
    write("先看内存");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const chat = await screen.findByTestId("thread-screen");
    expect(screen.getByTestId("subtask-unavailable-notice")).toHaveTextContent("第一条消息没有发送成功");
    expect(input()).toHaveValue("先看内存");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith(chat.dataset.threadId, "先看内存", [], undefined, expect.any(Function)));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("clears the text once the chat was created", async () => {
    openInference();
    write("先看内存");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByTestId("thread-screen");
    await waitFor(() => expect(input()).toHaveValue(""));
  });
});

describe("TaskOrchestratorModal in a project", () => {
  it("offers only the project's directories and starts a Thread of the project", async () => {
    setWidth(1440);
    const create = vi.spyOn(demo, "createThread");
    const home = buildProjectHomes(demo.machines(), demo.threads()).byKey.get(BOSUN)!;
    render(<TaskOrchestratorModal source={demo} home={home} onClose={vi.fn()} onCreated={vi.fn()} />);
    const allowed = new Set(home.members.map(m => m.machineId));
    const others = demo.machines().filter(m => !allowed.has(m.id));
    expect(others.length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("orchestrator-lead-project"));
    expect(screen.getAllByRole("option").map(o => o.textContent)).toEqual(["bosun"]);
    fireEvent.click(screen.getByTestId("orchestrator-lead-machine"));
    for (const m of others) expect(screen.queryByRole("option", { name: m.name })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId("orchestrator-lead-machine"), { key: "Escape" });

    fireEvent.change(screen.getByTestId("orchestrator-goal"), { target: { value: "升级依赖\n再跑测试" } });
    fireEvent.change(screen.getByTestId("orchestrator-worker-prompt:0"), { target: { value: "升级" } });
    fireEvent.click(screen.getByTestId("orchestrator-start"));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ home: "thr_bosun_main", title: "升级依赖" });
  });
});

describe("the list on a phone", () => {
  it("shows the code that the search looks for, and narrows to one machine", () => {
    setWidth(390);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("tab:tasks"));
    expect(screen.getByTestId("task-meta:thr_web_push")).toHaveTextContent(taskCode("thr_web_push"));
    fireEvent.click(screen.getByTestId("tasks-machine-filter-btn"));
    fireEvent.click(screen.getByTestId("tasks-machine-filter:dev_gpu_box_01"));
    expect(screen.getByTestId("tasks-machine-filter-btn")).toHaveTextContent(demo.machines().find(m => m.id === "dev_gpu_box_01")!.name);
    expect(screen.getByTestId("task-row:thr_kv_cache")).toBeInTheDocument();
    expect(screen.queryByTestId("task-row:thr_web_push")).not.toBeInTheDocument();
  });
});

describe("requests in the list", () => {
  it("approves a command without opening the Thread", async () => {
    setWidth(1440);
    const approve = vi.spyOn(demo, "approve");
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("task-asks:thr_web_push"));
    const [button] = within(screen.getByTestId("task-row:thr_web_push")).getAllByRole("button", { name: "批准一次" });
    fireEvent.click(button!);
    await waitFor(() => expect(approve).toHaveBeenCalledWith("thr_web_push", expect.any(String), "approve_once"));
    expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", "thr_bosun_main");
  });

  it("offers no approval for a request that needs more than one line to read", () => {
    setWidth(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("task-asks:thr_web_push"));
    const row = screen.getByTestId("task-row:thr_web_push");
    const requests = within(row).getAllByTestId(/^task-request:/);
    expect(within(row).getAllByRole("button", { name: "批准一次" }).length).toBeLessThan(requests.length);
  });
});

describe("TaskRequestRow", () => {
  const command: ApprovalItem = {
    kind: "approval",
    id: "ap",
    requestId: "ap",
    bindDigest: "",
    type: "command",
    who: "",
    cwd: "/repo/app",
    command: "make deploy",
    commandComplete: true,
    reason: "发布到测试环境",
    state: "pending",
    ts: 1,
  };
  const row = (item: ApprovalItem) => {
    const live = liveThread("thr_bosun_main");
    live.items.push(item);
    render(
      <TaskRequestRow
        source={demo}
        request={{ id: "r", label: "批准", title: "make deploy", target: { type: "thread", threadId: "thr_bosun_main", itemId: "ap" } } as WorkTaskRequest}
        onOpenTarget={vi.fn()}
      />,
    );
    return screen.queryByRole("button", { name: "批准一次" });
  };

  it("shows the command, where it runs and why before it can be approved", () => {
    expect(row(command)).toBeInTheDocument();
    const text = screen.getByTestId("task-request:r");
    for (const part of ["make deploy", "/repo/app", "发布到测试环境"]) expect(text).toHaveTextContent(part);
  });

  it("opens the Thread for a request that is not known to be complete", () => {
    const { commandComplete: _, ...unknown } = command;
    expect(row(unknown)).not.toBeInTheDocument();
  });

  it.each<[string, Partial<ApprovalItem>]>([
    ["reaches hosts", { hosts: ["a.test"] }],
    ["changes files", { diffs: [{ path: "a" }] as unknown as NonNullable<ApprovalItem["diffs"]> }],
    ["is a tool", { type: "tool" }],
  ])("opens the Thread for a request that %s", (_, extra) => {
    expect(row({ ...command, ...extra })).not.toBeInTheDocument();
  });
});

describe("NewProjectDialog", () => {
  function open(source: BosunDataSource = demo) {
    const calls = { onClose: vi.fn(), onOpenProject: vi.fn(), onCreated: vi.fn() };
    render(<NewProjectDialog source={source} homes={buildProjectHomes(source.machines(), source.threads())} {...calls} />);
    return calls;
  }
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it("creates a project without a directory, keeps its goal as context and sends its files", async () => {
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
    expect(send).toHaveBeenCalledWith(onCreated.mock.calls[0]![0], "", [expect.objectContaining({ name: "log.txt" })]);
    expect(demo.threads().find(t => t.id === onCreated.mock.calls[0]![0])?.projectContext?.goal).toBe("降到 200 毫秒");
  });

  it("does not create a second project when only what follows it failed", async () => {
    const create = vi.spyOn(demo, "createThread");
    vi.spyOn(demo, "setProjectContext").mockRejectedValueOnce(new Error("中继断开"));
    const { onCreated } = open();
    type("new-project-name", "接口性能");
    type("new-project-goal", "降到 200 毫秒");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    expect(await screen.findByRole("alert")).toHaveTextContent("中继断开");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("finishes the project it created in a directory after what follows failed", async () => {
    // The project's old chat is gone, so the directory is free.
    await demo.setThreadArchived("thr_bosun_main", true);
    const create = vi.spyOn(demo, "createThread");
    vi.spyOn(demo, "setProjectContext").mockRejectedValueOnce(new Error("中继断开"));
    const calls = { onClose: vi.fn(), onOpenProject: vi.fn(), onCreated: vi.fn(), onAddFolder: vi.fn() };
    const dialog = () => <NewProjectDialog source={demo} homes={buildProjectHomes(demo.machines(), demo.threads())} {...calls} />;
    const { rerender } = render(dialog());
    fireEvent.click(screen.getByTestId("new-project-add"));
    fireEvent.click(screen.getByRole("option", { name: "bosun" }));
    type("new-project-goal", "降到 200 毫秒");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    expect(await screen.findByRole("alert")).toHaveTextContent("中继断开");
    rerender(dialog());
    expect(screen.getByRole("alert")).toHaveTextContent("中继断开");
    expect(screen.getByTestId("new-project-submit")).toHaveTextContent("新建项目");
    fireEvent.click(screen.getByTestId("new-project-submit"));
    await waitFor(() => expect(calls.onCreated).toHaveBeenCalled());
    expect(calls.onOpenProject).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(demo.threads().find(t => t.id === calls.onCreated.mock.calls[0]![0])?.projectContext?.goal).toBe("降到 200 毫秒");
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
