// A computer that was set up again: what the pages show, ask and keep.
import { DemoDataSource, type Machine } from "@bosun/client-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { machinesInUse } from "./state/machine-roster.ts";

let demo: DemoDataSource;
let list: Machine[];
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
const change = (edit: (machine: Machine) => Machine) => act(async () => {
  list = list.map(edit);
  (demo as unknown as { emit(event: { type: "machines" }): void }).emit({ type: "machines" });
});
const inUse = () => machinesInUse(demo).map(m => m.id);
const card = () => screen.queryByTestId("replacement-question:dev_before");
const open = () => act(async () => { render(<App initialSource={demo} />); });

beforeEach(() => {
  setWidth(1280);
  localStorage.clear();
  sessionStorage.clear();
  demo = new DemoDataSource();
  const base = { ...demo.machines()[0]!, name: "mini", projects: [], isLocal: false };
  delete (base as Partial<Machine>).usage;
  list = [{ ...base, id: "dev_before", online: false }, { ...base, id: "dev_now", online: true }];
  vi.spyOn(demo, "machines").mockImplementation(() => list);
  const thread = demo.threads().find(t => !t.archived && !t.parentThreadId && t.role !== "project" && t.waiting.length === 0)!;
  const rows = [1, 2, 3].map(n => ({
    ...thread, id: `thr_${n}`, title: `会话 ${n}`,
    location: { ...thread.location, machineId: n === 1 ? "dev_now" : "dev_before", machineName: "mini", project: "", projectId: "", workspaceMode: "scratch" as const },
  }));
  vi.spyOn(demo, "threads").mockImplementation(() => rows);
});
afterEach(() => {
  cleanup();
  demo.close();
  vi.restoreAllMocks();
});

it("asks once about two machines of one name, and lists one after the answer", async () => {
  await open();
  expect(inUse()).toEqual(["dev_before", "dev_now"]);
  expect(card()).toHaveTextContent("它们是重装前后的同一台机器吗");
  await act(async () => click("replacement-same"));
  expect(inUse()).toEqual(["dev_now"]);
  expect(card()).toBeNull();
  // Nothing brings it back: the agents go off, and the current one goes away.
  await change(m => ({ ...m, online: false, runtimes: [] }));
  expect(inUse()).toEqual(["dev_now"]);
  // Really online, it is a machine again, and the answer no longer counts.
  await change(m => ({ ...m, online: true }));
  expect(inUse()).toEqual(["dev_before", "dev_now"]);
  await waitFor(() => expect(demo.machineReplacements().get("dev_before")?.by).toBeNull());
});

it("keeps two real machines apart, and does not ask again", async () => {
  await open();
  await act(async () => click("replacement-other"));
  expect(card()).toBeNull();
  expect(inUse()).toHaveLength(2);
  expect(machinesInUse(demo).map(m => m.name)).toEqual([expect.stringMatching(/^mini \(/), expect.stringMatching(/^mini \(/)]);
  expect(new Set(machinesInUse(demo).map(m => m.name)).size).toBe(2);
  await change(m => ({ ...m }));
  expect(card()).toBeNull();
});

it("can be put off, and says when an answer was not saved", async () => {
  await open();
  vi.spyOn(demo, "replaceMachines").mockRejectedValueOnce(new Error("offline"));
  await act(async () => click("replacement-same"));
  expect(card()).toHaveTextContent("没有保存成功");
  expect(inUse()).toHaveLength(2);
  click("replacement-later");
  expect(card()).toBeNull();
  expect(demo.machineReplacements().size).toBe(0);
});

it("asks on a phone too", async () => {
  setWidth(390);
  await open();
  expect(screen.queryByTestId("thread-section:history")).toBeNull();
  await act(async () => click("replacement-same"));
  expect(inUse()).toEqual(["dev_now"]);
  const rows = (section: string) => within(screen.getByTestId(`thread-section:${section}`)).getAllByText(/^会话 \d$/).map(el => el.textContent);
  expect(rows("sessions")).toEqual(["会话 1"]);
  expect(rows("history")).toEqual(["会话 2", "会话 3"]);
});

it("shows earlier conversations once, as history, and starts nothing on the old enrollment", async () => {
  await demo.replaceMachines(new Map([["dev_before", { by: "dev_now", sure: true }]]));
  const loading = vi.fn(() => true);
  Object.assign(demo, { threadsLoading: loading });
  await open();
  expect(screen.getByTestId("threads-syncing")).toHaveTextContent("正在同步历史会话");
  for (const n of [1, 2, 3]) expect(screen.getAllByText(`会话 ${n}`)).toHaveLength(1);
  expect(screen.getAllByText("历史会话")).toHaveLength(1);
  expect(screen.getByText("历史会话").parentElement!).toHaveTextContent("mini 重装前 · 2 个会话");
  loading.mockReturnValue(false);
  await change(m => ({ ...m }));
  expect(screen.queryByTestId("threads-syncing")).toBeNull();

  const send = vi.spyOn(demo, "sendMessage");
  const snapshot = { ...demo.thread("thr_kv_cache")!, items: [] };
  vi.spyOn(demo, "thread").mockImplementation(id => (id === "thr_2"
    ? { ...snapshot, summary: demo.threads()[1]! } : undefined));
  click("thread-row:thr_2");
  expect(screen.getByTestId("replaced-enrollment")).toHaveTextContent("新消息不会再发到旧注册");
  expect(within(screen.getByTestId("thread-screen")).queryByTestId("composer-input")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});
