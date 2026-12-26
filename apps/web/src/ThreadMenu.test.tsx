import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

const THREAD = "thr_web_push";
let demo: DemoDataSource;

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const openMenu = (id = THREAD) => {
  fireEvent.contextMenu(screen.getByTestId(`thread-row-shell:${id}`));
  return screen.getByTestId("thread-menu-popover");
};
const start = (width = 1280) => {
  window.innerWidth = width;
  render(<App initialSource={demo} />);
};
const labels = (menu: HTMLElement) => within(menu).getAllByRole("menuitem").map(entry => entry.querySelector("span")!.textContent);

describe("the menu of a thread", () => {
  beforeEach(() => { demo = new DemoDataSource(); });

  it("has the reversible entries first and the deletion last", () => {
    start();
    const entries = labels(openMenu());
    expect(entries.at(-1)).toBe("删除线程");
    expect(entries.indexOf("重命名")).toBeLessThan(entries.indexOf("复制"));
    expect(entries.indexOf("归档")).toBe(entries.length - 2);
  });

  it("offers no deletion where the machine or the server can't do it", () => {
    demo.canDeleteThread = () => false;
    start();
    expect(labels(openMenu())).not.toContain("删除线程");
  });

  it("gives a thread a new name and a ticket", async () => {
    start();
    openMenu();
    click("thread-rename-btn");
    const title = screen.getByTestId("thread-rename-input");
    fireEvent.change(title, { target: { value: "字".repeat(201) } });
    expect(screen.getByTestId("thread-rename-note")).toHaveTextContent("标题最多 200 个字");
    expect(screen.getByTestId("thread-rename-save")).toBeDisabled();
    fireEvent.change(title, { target: { value: " 推送通知 " } });
    fireEvent.change(screen.getByTestId("thread-ticket-input"), { target: { value: "BOS-7" } });
    fireEvent.keyDown(title, { key: "Enter", isComposing: true });
    expect(screen.getByTestId("thread-rename-dialog")).toBeInTheDocument();
    fireEvent.keyDown(title, { key: "Enter" });
    await waitFor(() => expect(screen.queryByTestId("thread-rename-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId(`thread-title:${THREAD}`)).toHaveTextContent("推送通知");
    expect(screen.getByTestId(`ticket:${THREAD}`)).toHaveTextContent("BOS-7");
  });

  it("keeps the dialog and what was typed when the name was not saved", async () => {
    demo.setThreadTitle = () => Promise.reject(new ProtocolError("backpressure", "x"));
    start();
    openMenu();
    click("thread-rename-btn");
    fireEvent.change(screen.getByTestId("thread-rename-input"), { target: { value: "新名字" } });
    click("thread-rename-save");
    expect(await screen.findByText("待同步的修改太多，稍后重试。")).toBeInTheDocument();
    expect(screen.getByTestId("thread-rename-input")).toHaveValue("新名字");
  });

  it("marks a task and takes the mark back", async () => {
    start();
    openMenu();
    click("thread-status-todo-btn");
    await waitFor(() => expect(demo.thread(THREAD)!.summary.workStatus?.value).toBe("todo"));
    await waitFor(() => expect(screen.queryByTestId("thread-menu-popover")).not.toBeInTheDocument());
    openMenu();
    click("thread-status-clear-btn");
    await waitFor(() => expect(demo.thread(THREAD)!.summary.workStatus).toBeUndefined());
  });

  it("takes the mark back with the next message", async () => {
    await demo.setThreadWorkStatus(THREAD, "todo");
    start();
    click(`thread-row:${THREAD}`);
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "继续" } });
    fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
    await waitFor(() => expect(demo.thread(THREAD)!.summary.workStatus).toBeUndefined());
  });

  it("says in the menu why a change was not kept", async () => {
    demo.setThreadPinned = () => Promise.reject(new ProtocolError("missing_key", "x"));
    start();
    openMenu();
    click("thread-pin-btn");
    expect(await screen.findByTestId("thread-menu-popover-error")).toHaveTextContent("线程密钥正在更新，稍后重试。");
  });

  it("deletes a thread for good after one question, and closes it", async () => {
    start();
    click(`thread-row:${THREAD}`);
    openMenu();
    click("thread-delete-btn");
    expect(screen.getByTestId("thread-delete-dialog")).toHaveTextContent("无法恢复");
    click("thread-delete-confirm");
    await waitFor(() => expect(screen.queryByTestId(`thread-row:${THREAD}`)).not.toBeInTheDocument());
    expect(screen.queryByTestId("thread-delete-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("new-thread-screen")).toBeInTheDocument();
  });

  it("tries a deletion again only where that can help", async () => {
    const remove = vi.fn().mockRejectedValueOnce(new ProtocolError("timeout", "x")).mockRejectedValueOnce(new ProtocolError("not_client", "x"));
    demo.deleteThread = remove;
    start();
    openMenu();
    click("thread-delete-btn");
    click("thread-delete-confirm");
    expect(await screen.findByTestId("thread-delete-error")).toHaveTextContent("不确定有没有删除");
    fireEvent.click(screen.getByText("重试删除"));
    expect(await screen.findByText(/重试也不会成功/)).toBeInTheDocument();
    expect(screen.queryByTestId("thread-delete-confirm")).not.toBeInTheDocument();
    click("thread-delete-cancel");
    expect(screen.getByTestId(`thread-row:${THREAD}`)).toBeInTheDocument();
  });

  it("renames and deletes on a phone too", async () => {
    start(390);
    click(`thread-row:${THREAD}`);
    click("thread-more-btn");
    click("thread-rename-btn");
    fireEvent.change(screen.getByTestId("thread-rename-input"), { target: { value: "手机上改的" } });
    click("thread-rename-save");
    await waitFor(() => expect(demo.thread(THREAD)!.summary.title).toBe("手机上改的"));
    click("thread-more-btn");
    click("thread-delete-btn");
    click("thread-delete-confirm");
    await waitFor(() => expect(screen.queryByTestId("thread-screen")).not.toBeInTheDocument());
    expect(screen.queryByTestId(`thread-row:${THREAD}`)).not.toBeInTheDocument();
  });
});

describe("a list of threads that is not there yet", () => {
  beforeEach(() => {
    demo = new DemoDataSource();
    demo.threads = () => [];
  });

  it("shows that it is on its way, and what it waits for when that takes long", async () => {
    vi.useFakeTimers();
    demo.connection = () => "connecting";
    start();
    expect(screen.queryByTestId("sidebar-loading")).not.toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(400);
    expect(screen.getByTestId("sidebar-loading")).toHaveTextContent("正在读取线程…");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(screen.getByTestId("sidebar-loading")).toHaveTextContent("已超过 10 秒");
    vi.useRealTimers();
  });

  it("offers to try again when it could not be read", () => {
    const reconnect = vi.fn(() => Promise.resolve());
    Object.assign(demo, { connection: () => "offline", reconnect });
    start();
    click("sidebar-retry");
    expect(reconnect).toHaveBeenCalledOnce();
  });
});

describe("archived threads in the sidebar", () => {
  it("are found by the filter and can come back", async () => {
    demo = new DemoDataSource();
    await demo.setThreadArchived(THREAD, true);
    start();
    expect(screen.queryByTestId(`thread-row:${THREAD}`)).not.toBeInTheDocument();
    click("sidebar-filter-options");
    click("sidebar-show-archived");
    fireEvent.change(screen.getByTestId("thread-search"), { target: { value: demo.thread(THREAD)!.summary.title } });
    expect(screen.getByTestId(`thread-row:${THREAD}`)).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar-filter-empty")).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByTestId(`thread-row:${THREAD}`));
    click("thread-archive-btn");
    await waitFor(() => expect(demo.thread(THREAD)!.summary.archived).toBe(false));
  });
});
