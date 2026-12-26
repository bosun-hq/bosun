import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { waitingRows } from "./components/sidebar-model.ts";

let demo: DemoDataSource;
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
  demo = new DemoDataSource();
});
afterEach(() => {
  cleanup();
  demo.close();
});

it("shows a session that waits with several requests once, and opens the most urgent one", () => {
  const all = demo.attentionItems();
  const rows = waitingRows(all, demo.threads(), () => undefined);
  expect(rows.length).toBeLessThan(all.length);
  const web = rows.find(r => r.key === "thr_web_push")!;
  expect(web.title).toBe(demo.thread("thr_web_push")!.summary.title);
  expect(web.detail).toMatch(/^批准 · \d$/);
  expect(web.item.kind).toBe("approval");
  render(<App initialSource={demo} />);
  expect(screen.getByTestId("waiting-header")).toHaveTextContent(`等你处理 · ${rows.length}`);
});

it("lists what waits and what runs in the status bar, and opens it", async () => {
  render(<App initialSource={demo} />);
  fireEvent.click(screen.getByTestId("status-running"));
  const list = await screen.findByTestId("status-tasks");
  const item = demo.attentionItems().find(i => i.kind === "secret")!;
  // The same numbers as in the sidebar.
  const rows = waitingRows(demo.attentionItems(), demo.threads(), () => undefined).length;
  expect(screen.getByTestId("status-waiting")).toHaveTextContent(`${rows} 等你`);
  const tab = screen.getByTestId("sidebar-status:running").getAttribute("aria-label");
  expect(screen.getByTestId("status-running")).toHaveAccessibleName(`${tab!.replace("，", " ").replace(" 个", "")}，查看运行与等待列表`);
  const row = within(list).getByTestId(`status-task:${item.id}`);
  expect(row).toHaveTextContent("等你填写密钥");
  fireEvent.click(row);
  await waitFor(() => expect(screen.queryByTestId("status-tasks")).not.toBeInTheDocument());
  expect(screen.getByTestId(`thread-row:${item.threadId}`).className).toContain("active");
});

it("keeps the choice about sleeping, and tells the app again at the next start", async () => {
  const keepAwake = vi.fn(async (_on: boolean) => {});
  Object.assign(demo, { keepAwake });
  render(<App initialSource={demo} />);
  expect(keepAwake).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("status-connection"));
  const toggle = within(await screen.findByTestId("keep-awake")).getByRole("switch");
  expect(toggle).toHaveAttribute("aria-checked", "true");
  await act(async () => void fireEvent.click(toggle));
  expect(keepAwake).toHaveBeenLastCalledWith(false);
  cleanup();
  keepAwake.mockClear();
  render(<App initialSource={demo} />);
  await waitFor(() => expect(keepAwake).toHaveBeenCalledWith(false));
});

it("has no such switch where the app cannot keep the computer awake", async () => {
  render(<App initialSource={demo} />);
  fireEvent.click(screen.getByTestId("status-connection"));
  expect(await screen.findByTestId("connection-relay")).toHaveTextContent("端到端加密");
  expect(screen.queryByTestId("keep-awake")).not.toBeInTheDocument();
});

it.each([[1440, "status-connection"], [390, "server-lost"]] as const)("says that the server cannot be reached once waiting did not help, at %s px", async (width, id) => {
  vi.stubGlobal("innerWidth", width);
  vi.useFakeTimers();
  try {
    vi.spyOn(demo, "connection").mockReturnValue("reconnecting");
    render(<App initialSource={demo} />);
    // A short gap is no trouble to tell of.
    expect(document.body).not.toHaveTextContent("连不上服务器");
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(screen.getByTestId(id)).toHaveTextContent("连不上服务器");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("says that the server cannot be reached while the app is connected to its own computer alone", async () => {
  vi.useFakeTimers();
  try {
    const away = vi.fn(() => true);
    Object.assign(demo, { serverAway: away });
    render(<App initialSource={demo} />);
    expect(screen.getByTestId("status-connection")).toHaveTextContent("正在连接");
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(screen.getByTestId("status-connection")).toHaveTextContent("连不上服务器");
  } finally {
    vi.useRealTimers();
  }
});
