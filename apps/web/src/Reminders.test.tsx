import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DesktopBridgeDataSource, tooLargeText, type ThreadSummary } from "@bosun/client-core";
import { App } from "./App.tsx";
import { BANNER_MS, NotificationBanners } from "./components/NotificationBanners.tsx";
import { buildSidebarGroups } from "./components/sidebar-model.ts";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("goes by itself after a few seconds, and stays while the pointer is on it", () => {
  vi.useFakeTimers();
  const gone = vi.fn();
  render(<NotificationBanners
    banners={[{ id: "a", threadId: "thr_1", itemId: "i", title: "修登录页", body: "rm -rf build", ask: "等你批准", ts: 0 }]}
    showContent={false} onOpen={() => {}} onDismiss={gone} onMuteThread={() => {}} />);
  expect(screen.getByTestId("notify-banner:a")).toHaveTextContent("修登录页");
  expect(screen.getByTestId("notify-banner:a")).not.toHaveTextContent("rm -rf");
  fireEvent.pointerEnter(screen.getByTestId("notification-banners"));
  act(() => void vi.advanceTimersByTime(BANNER_MS * 2));
  expect(gone).not.toHaveBeenCalled();
  fireEvent.pointerLeave(screen.getByTestId("notification-banners"));
  act(() => void vi.advanceTimersByTime(BANNER_MS));
  expect(gone).toHaveBeenCalledWith("a");
});

it("shows in the app for a thread that is not open", async () => {
  const thread = (id: string, title: string, waiting: boolean) => ({
    id, title, runtime: "codex", machineId: "dev_mac", machineName: "Mac", permissionMode: "auto", workspaceMode: "main_dir",
    workStatus: "in_progress", badge: waiting ? { waiting: "approval" } : "done", unreadCount: 0, pendingAttentionCount: waiting ? 1 : 0,
    pinned: false, archived: false, preview: "", updatedAtMs: Date.now(), runtimeEpoch: 0,
  });
  const snapshot = (waiting: boolean) => ({
    state: {
      connectionState: { kind: "connected" }, authState: { kind: "signed_in", accountId: "acct_1", deviceId: "dev_app" },
      machines: [{ id: "dev_mac", name: "Mac", online: true, isLocal: true, platform: "macos", runtimes: [] }], projects: [],
      threads: [thread("thr_open", "打开着的", false), thread("thr_other", "修登录页", waiting)],
      attention: waiting ? [{ id: "att_1", requestId: "req_1", threadId: "thr_other", threadTitle: "修登录页", machineName: "Mac", kind: "approval", title: "运行命令", subtitle: "rm x", createdAtMs: Date.now() }] : [],
      subtasks: [], usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      settings: {}, toasts: [],
    },
    devices: [], threadDetails: {},
  });
  const source = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" }, snapshot(false) as never,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" } }), { status: 200 }) } as never,
  );
  render(<App initialSource={source} />);
  fireEvent.click(await screen.findByTestId("thread-row:thr_open"));
  await act(async () => void (source as unknown as { applySnapshot: (s: unknown) => void }).applySnapshot(snapshot(true)));
  expect(await screen.findByTestId("notify-banner:att_1")).toHaveTextContent("修登录页");
  source.close();
});

it("names the file that is too large to be sent", () => {
  const big = { name: "录屏.mov", type: "video/quicktime", size: 63_000_000 };
  expect(tooLargeText([big, { name: "a.txt", type: "text/plain", size: 10 }]).notice).toBe("没有添加 “录屏.mov”：文件不能超过 50 MB");
  expect(tooLargeText([{ name: "a.txt", type: "text/plain", size: 10 }]).notice).toBeNull();
});

it("keeps what was put aside for later after the threads that go on", () => {
  const row = (id: string, updatedAt: number, later: boolean) => ({
    id, title: id, updatedAt, waiting: [], badge: "done", running: false, messageCount: 1, unread: 0,
    location: { machineId: "m", machineName: "Mac", projectName: "p", projectPath: "/p" },
    ...(later ? { workStatus: { value: "todo", at: updatedAt } } : {}),
  }) as unknown as ThreadSummary;
  const [group] = buildSidebarGroups({
    threads: [row("later", 9, true), row("new", 5, false), row("old", 1, false)], machines: [], subtasksByParent: new Map(),
    filter: { query: "", machineId: null, status: "all", groupBy: "machine" }, expandedGroups: new Set(), selectedId: null,
  } as never);
  expect(group!.threads.map(t => t.id)).toEqual(["new", "old", "later"]);
});
