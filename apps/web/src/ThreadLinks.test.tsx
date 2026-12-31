import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, linkedThreads } from "@bosun/client-core";
import { App } from "./App.tsx";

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

const openTasks = (width: number) => {
  setWidth(width);
  render(<App initialSource={demo} />);
  fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
  fireEvent.click(screen.getByTestId("project-tab:tasks"));
};
const openThread = (width: number, id: string) => {
  openTasks(width);
  fireEvent.click(screen.getByTestId(`task-open:${id}`));
};
const current = () => screen.getByTestId("thread-screen").getAttribute("data-thread-id");
const linkedTo = (id: string) => linkedThreads(demo.threads(), id).map(t => t.id);

describe("links between threads", () => {
  it("shows a link on both sides and opens the other thread", () => {
    openThread(375, "thr_web_push");
    fireEvent.click(screen.getByTestId("thread-links"));
    const strip = screen.getByTestId("thread-links-menu");
    expect(strip).toHaveTextContent("移动端安全区域与统一分段控件校准");
    expect(strip).toHaveTextContent("进行中");
    fireEvent.click(within(strip).getByTestId("thread-link:thr_mobile_tabs"));
    expect(current()).toBe("thr_mobile_tabs");
    fireEvent.click(screen.getByTestId("thread-links"));
    expect(screen.getByTestId("thread-link:thr_web_push")).toBeInTheDocument();
  });

  it("removes and adds a link in the dialog", async () => {
    openThread(375, "thr_mobile_tabs");
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-link-btn"));
    const choice = () => screen.getByTestId("link-choice:thr_web_push");
    expect(choice()).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("link-choice:thr_bosun_main")).not.toBeInTheDocument();
    expect(screen.queryByTestId("link-choice:thr_kv_cache")).not.toBeInTheDocument();
    fireEvent.click(choice());
    await waitFor(() => expect(choice()).toHaveAttribute("aria-pressed", "false"));
    expect(screen.queryByTestId("thread-links")).not.toBeInTheDocument();
    fireEvent.click(choice());
    await waitFor(() => expect(linkedTo("thr_web_push")).toEqual(["thr_mobile_tabs"]));
    fireEvent.change(screen.getByTestId("link-threads-search"), { target: { value: "没有这个线程" } });
    expect(screen.getByTestId("link-threads-dialog")).toHaveTextContent("没有找到线程");
  });

  it("says why a link was not saved", async () => {
    openThread(375, "thr_mobile_tabs");
    vi.spyOn(demo, "linkThread").mockRejectedValueOnce(Object.assign(new Error("full"), { code: "too_large" }));
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-link-btn"));
    fireEvent.click(screen.getByTestId("link-choice:thr_web_push"));
    expect(await screen.findByRole("alert")).toHaveTextContent("最多关联 16 个");
  });

  it("is in the thread's menu on a desktop, and not for a main chat", () => {
    setWidth(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
    const menu = () => within(screen.getByTestId("desktop-topbar-actions")).getAllByRole("button")[0]!;
    fireEvent.click(menu());
    expect(screen.queryByTestId("thread-link-btn")).not.toBeInTheDocument();
    fireEvent.click(menu());
    fireEvent.click(screen.getByTestId("project-tab:tasks"));
    fireEvent.click(screen.getByTestId("task-open:thr_web_push"));
    fireEvent.click(menu());
    fireEvent.click(screen.getByTestId("thread-link-btn"));
    expect(screen.getByTestId("link-threads-dialog")).toBeInTheDocument();
  });

  it("links a new thread from the start", async () => {
    openTasks(1440);
    const create = vi.spyOn(demo, "createThread");
    fireEvent.click(screen.getByTestId("project-new-thread"));
    fireEvent.click(screen.getByTestId("new-thread-links-btn"));
    fireEvent.click(screen.getByTestId("link-choice:thr_mobile_tabs"));
    fireEvent.click(screen.getByTestId("link-threads-done"));
    expect(screen.getByTestId("new-thread-links-btn")).toHaveTextContent("关联 1 个线程");
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "接着校准" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0].links).toEqual(["thr_mobile_tabs"]);
  });
});

describe("search in a project", () => {
  const search = (value: string) => fireEvent.change(screen.getByTestId("tasks-search"), { target: { value } });

  it.each([375, 1440])("opens the thread at the message that was found (%i px)", width => {
    openTasks(width);
    search("选中滑块");
    expect(screen.queryByTestId("task-row:thr_web_push")).not.toBeInTheDocument();
    const hit = screen.getByTestId("project-search-hit:thr_mobile_tabs:itm_mt_a1");
    expect(hit).toHaveTextContent("移动端安全区域与统一分段控件校准");
    expect(hit).toHaveTextContent("智能体的消息 · MacBook Pro");
    expect(hit.querySelector("mark")).toHaveTextContent("选中滑块");
    fireEvent.click(hit);
    expect(current()).toBe("thr_mobile_tabs");
    expect(document.getElementById("timeline-item-itm_mt_a1")).toHaveClass("bosun-jumped-to");
  });

  it("leads from a decision to the project's context, and comes back to the list", () => {
    openTasks(1440);
    search("没有这个词吧");
    expect(screen.getByTestId("project-search-results")).toHaveTextContent("没有找到");
    fireEvent.click(screen.getByTestId("tasks-search-clear"));
    expect(screen.getByTestId("task-row:thr_web_push")).toBeInTheDocument();
    search("正文由客户端解密");
    fireEvent.click(screen.getByTestId(/^project-search-hit:decision:/));
    expect(screen.queryByTestId("project-search-results")).not.toBeInTheDocument();
  });

  it("says when messages of a thread are missing", () => {
    (demo as { isThreadIncomplete?: (id: string) => boolean }).isThreadIncomplete = id => id === "thr_mobile_tabs";
    openTasks(1440);
    search("推送");
    expect(screen.getByTestId("project-search-incomplete")).toHaveTextContent("1 个线程的消息没有同步完整");
  });
});
