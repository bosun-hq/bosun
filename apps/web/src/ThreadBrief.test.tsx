import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { buildProjectHomes, DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { ticketStart } from "./components/Tickets.tsx";
import { ThreadBriefBar } from "./components/ThreadBrief.tsx";

const BOSUN = "remote:github.com/bosun-hq/bosun";
const CHAT = "thr_bosun_main";
const THREAD = "thr_web_push";
const TICKET = "tkt_demo_quiet_hours";

let demo: DemoDataSource;
beforeEach(() => {
  demo = new DemoDataSource();
  window.localStorage.clear();
  window.innerWidth = 1440;
});
afterEach(() => {
  cleanup();
  demo.close();
});

const thread = (id = THREAD) => demo.threads().find(t => t.id === id)!;

function Bar() {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => demo.subscribe(redraw), []);
  return <ThreadBriefBar source={demo} threadId={THREAD} />;
}

describe("the brief of a Thread", () => {
  it("tells that the agent changed it, shows the change and takes it back", async () => {
    render(<Bar />);
    const bar = screen.getByTestId("thread-brief");
    expect(bar).toHaveAccessibleName(/浏览器推送改用 aes128gcm.*智能体.*更新/);
    expect(bar.querySelector(".status-dot")).toBeInTheDocument();
    fireEvent.click(bar);
    expect(within(screen.getByTestId("thread-brief-body")).getByRole("heading", { name: "为什么" })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("thread-brief-compare"));
    expect(screen.getByTestId("diff:需求文档").querySelector(".diff-line--add:last-child")).toHaveTextContent("- 点通知直接到对应的审批卡片");
    fireEvent.click(screen.getByTestId("thread-brief-restore"));
    await waitFor(() => expect(thread().brief).toMatchObject({ rev: 3, by: "user" }));
    expect(thread().brief!.text).not.toContain("点通知直接到");
    expect(await screen.findByTestId("thread-brief-edit")).toBeEnabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("thread-brief-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("thread-brief").querySelector(".status-dot")).not.toBeInTheDocument();
  });

  it("keeps what was typed when the window closes or the text changes elsewhere", async () => {
    render(<Bar />);
    const open = () => fireEvent.click(screen.getByTestId("thread-brief"));
    open();
    fireEvent.click(screen.getByTestId("thread-brief-edit"));
    fireEvent.change(screen.getByTestId("thread-brief-text"), { target: { value: "我写的" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    open();
    expect(screen.getByTestId("thread-brief-text")).toHaveValue("我写的");

    vi.spyOn(demo, "setThreadBrief").mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "conflict" }));
    fireEvent.click(screen.getByTestId("thread-brief-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("刚在别处改过");
    await act(() => demo.setThreadBrief(THREAD, { rev: 2, text: "别处写的" }));
    fireEvent.click(screen.getByTestId("thread-brief-compare"));
    expect(screen.getByTestId("diff:需求文档").querySelector(".diff-line--add:last-child")).toHaveTextContent("别处写的");
    fireEvent.click(screen.getByTestId("thread-brief-compare"));
    fireEvent.click(screen.getByTestId("thread-brief-save"));
    await waitFor(() => expect(thread().brief).toMatchObject({ rev: 4, text: "我写的" }));
  });

  it("is written in a Thread that has none, and is not offered on an old machine", async () => {
    delete thread().brief;
    const { unmount } = render(<Bar />);
    fireEvent.click(screen.getByTestId("thread-brief"));
    fireEvent.change(screen.getByTestId("thread-brief-text"), { target: { value: "## 目标\n上线" } });
    fireEvent.click(screen.getByTestId("thread-brief-save"));
    expect(await screen.findByTestId("thread-brief-body")).toHaveTextContent("上线");
    expect(screen.getByTestId("thread-brief")).toHaveAccessibleName(/上线/);
    unmount();

    delete thread().brief;
    vi.spyOn(demo, "machines").mockReturnValue(demo.machines().map(m => ({ ...m, supportsThreadBrief: false })));
    render(<Bar />);
    expect(screen.queryByTestId("thread-brief")).not.toBeInTheDocument();
  });

  it("can be read but not changed while the machine is off", () => {
    vi.spyOn(demo, "machines").mockReturnValue(demo.machines().map(m => ({ ...m, online: false })));
    render(<Bar />);
    fireEvent.click(screen.getByTestId("thread-brief"));
    expect(screen.getByTestId("thread-brief-body")).toHaveTextContent("Safari");
    expect(screen.getByTestId("thread-brief-caption")).toHaveTextContent("离线");
    expect(screen.queryByTestId("thread-brief-edit")).not.toBeInTheDocument();
  });
});

describe("tickets for later", () => {
  const openTasks = () => {
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
  };

  it("are written down, changed and deleted without a Thread", async () => {
    openTasks();
    const before = demo.threads().length;
    fireEvent.click(screen.getByTestId("project-new-ticket"));
    expect(screen.getByTestId("ticket-save")).toBeDisabled();
    fireEvent.change(screen.getByTestId("ticket-title"), { target: { value: "支持导出" } });
    fireEvent.change(screen.getByTestId("ticket-text"), { target: { value: "财务每月要用" } });
    fireEvent.click(screen.getByTestId("ticket-save"));
    const added = await within(screen.getByTestId("task-group-todo")).findByText("支持导出");
    fireEvent.click(added);
    fireEvent.change(screen.getByTestId("ticket-title"), { target: { value: "支持导出 CSV" } });
    fireEvent.click(screen.getByTestId("ticket-save"));
    fireEvent.click(await screen.findByText("支持导出 CSV"));
    fireEvent.click(screen.getByTestId("ticket-delete"));
    fireEvent.click(screen.getByTestId("ticket-delete-confirm"));
    await waitFor(() => expect(screen.queryByText("支持导出 CSV")).not.toBeInTheDocument());
    expect(demo.threads()).toHaveLength(before);
  });

  it("start with one press as a Thread that has the document as its brief", async () => {
    const create = vi.spyOn(demo, "createThread");
    openTasks();
    fireEvent.click(screen.getByTestId(`ticket-start:${TICKET}`));
    await waitFor(() => expect(screen.getByTestId("thread-screen")).toHaveTextContent("推送支持免打扰时段"));
    const input = create.mock.calls[0]![0];
    expect(input).toMatchObject({ home: CHAT, ticket: TICKET, title: "推送支持免打扰时段", workspaceMode: "worktree", brief: { by: "user" } });
    expect(input.runtimeId).toBe(thread(CHAT).location.runtimeId);
    expect(screen.getByTestId("thread-brief")).toHaveAccessibleName(/晚上 11 点到早上 7 点/);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    expect(screen.queryByTestId(`ticket:${TICKET}`)).not.toBeInTheDocument();
  });

  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const ticket = (id = TICKET) => thread(CHAT).tickets!.find(t => t.id === id)!;

  it("warn before a draft replaces what was written elsewhere", async () => {
    openTasks();
    const open = () => fireEvent.click(screen.getByTestId(`ticket-open:${TICKET}`));
    const elsewhere = (text: string) => act(() => demo.saveTicket(CHAT, { ...ticket(), text }));
    open();
    await elsewhere("第一次改");
    // Nothing was typed, so the window follows.
    expect(screen.getByTestId("ticket-text")).toHaveValue("第一次改");
    expect(screen.getByTestId("ticket-save")).toBeDisabled();
    type("ticket-text", "我写的");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await elsewhere("第二次改");
    open();
    expect(screen.getByTestId("ticket-text")).toHaveValue("我写的");
    expect(screen.getByTestId("ticket-dialog")).toHaveTextContent("刚在别处改过，保存后会以你写的为准");
    fireEvent.click(screen.getByTestId("ticket-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-dialog")).not.toBeInTheDocument());
    expect(ticket().text).toBe("我写的");
    open();
    expect(screen.getByTestId("ticket-dialog")).not.toHaveTextContent("刚在别处改过");
  });

  it.each([false, true])("can be saved again when the answer to the first save got lost (changed since: %s)", async changed => {
    openTasks();
    const real = demo.saveTicket.bind(demo);
    const save = vi.spyOn(demo, "saveTicket").mockImplementationOnce(async (...args) => {
      await real(...args);
      throw new Error("中继断开");
    });
    fireEvent.click(screen.getByTestId("project-new-ticket"));
    type("ticket-title", "支持导出");
    fireEvent.click(screen.getByTestId("ticket-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("中继断开");
    if (changed) type("ticket-title", "支持导出 CSV");
    expect(screen.getByTestId("ticket-dialog")).not.toHaveTextContent("刚在别处改过");
    fireEvent.click(screen.getByTestId("ticket-save"));
    await waitFor(() => expect(screen.queryByTestId("ticket-dialog")).not.toBeInTheDocument());
    expect(save).toHaveBeenCalledTimes(changed ? 2 : 1);
    expect(thread(CHAT).tickets!.filter(t => t.title.startsWith("支持导出")).map(t => t.title)).toEqual([changed ? "支持导出 CSV" : "支持导出"]);
  });

  it.each([true, false])("give back what the first message carried when it fails (machine keeps briefs: %s)", async keeps => {
    vi.spyOn(demo, "machines").mockReturnValue(demo.machines().map(m => ({ ...m, supportsThreadBrief: keeps })));
    vi.spyOn(demo, "createThread").mockImplementationOnce(async input => {
      const threadId = await DemoDataSource.prototype.createThread.call(demo, { ...input, text: "" });
      throw Object.assign(new Error("中继断开"), { threadId });
    });
    openTasks();
    const { title, text } = ticket();
    fireEvent.click(screen.getByTestId(`ticket-start:${TICKET}`));
    await screen.findByTestId("thread-screen");
    await waitFor(() => expect(screen.getByTestId("composer-input")).toHaveValue(keeps ? title : `${title}\n\n${text}`));
  });

  it("start on the machine and agent that the user picks", async () => {
    const create = vi.spyOn(demo, "createThread");
    openTasks();
    fireEvent.click(screen.getByTestId(`ticket-choose:${TICKET}`));
    fireEvent.click(screen.getByTestId("ticket-runtime"));
    fireEvent.click(screen.getByRole("option", { name: "Codex" }));
    fireEvent.click(screen.getByTestId("ticket-start-confirm"));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0].runtimeId).toBe("codex");
  });

  it("say why a machine cannot take one", () => {
    const home = buildProjectHomes(demo.machines(), demo.threads()).byKey.get(BOSUN)!;
    const without = demo.machines().find(m => m.online && !home.members.some(p => p.machineId === m.id));
    if (without) expect(ticketStart(demo, home, { machineId: without.id }).reason).toContain("还没有这个仓库");
    vi.spyOn(demo, "machines").mockReturnValue(demo.machines().map(m => ({ ...m, online: false })));
    const start = ticketStart(demo, home);
    expect(start.input).toBeUndefined();
    expect(start.reason).toContain("离线");
  });
});
