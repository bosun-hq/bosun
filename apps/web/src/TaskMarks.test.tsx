import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";

const BOSUN = "remote:github.com/bosun-hq/bosun";
const CHAT = "thr_bosun_main";

let demo: DemoDataSource;
let ticket: string;
beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
  demo = new DemoDataSource();
  ticket = demo.threads().find(t => t.id === CHAT)!.tickets!.find(t => !t.closed)!.id;
});
afterEach(() => {
  cleanup();
  demo.close();
});

const openTasks = () => {
  render(<App initialSource={demo} />);
  fireEvent.click(screen.getByTestId(`project-row:${BOSUN}`));
  return within(screen.getByTestId("project-screen"));
};

it("puts a task into a new group, renames the group and marks the task as finished", async () => {
  const list = openTasks();
  fireEvent.click(list.getByTestId(`task-group-set:${ticket}`));
  fireEvent.change(screen.getByTestId("task-group-name"), { target: { value: "发布" } });
  fireEvent.click(screen.getByTestId("task-group-save"));
  const group = await list.findByTestId("task-group-own:发布");
  expect(within(group).getByTestId(`ticket:${ticket}`)).toBeInTheDocument();

  fireEvent.click(list.getByTestId("task-group-rename:发布"));
  fireEvent.change(screen.getByTestId("task-group-name"), { target: { value: "v2" } });
  fireEvent.click(screen.getByTestId("task-group-save"));
  expect(await list.findByTestId("task-group-own:v2")).toBeInTheDocument();

  fireEvent.click(list.getByTestId(`task-done:${ticket}`));
  expect(await list.findByText("标为未完成")).toBeInTheDocument();
  expect(list.queryByTestId(`ticket-start:${ticket}`)).not.toBeInTheDocument();
  fireEvent.click(list.getByText("标为未完成"));
  expect(await list.findByTestId(`ticket-start:${ticket}`)).toBeInTheDocument();
});

it("saves a mark once however often the button is pressed, and says why it failed", async () => {
  let fail!: (err: Error) => void;
  const mark = vi.spyOn(demo, "setTicketMark").mockReturnValue(new Promise((_, reject) => (fail = reject)));
  const list = openTasks();
  const button = list.getByTestId(`task-done:${ticket}`);
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(button).toHaveTextContent("正在保存…");
  fail(new Error("机器离线"));
  expect(await within(list.getByTestId(`ticket:${ticket}`)).findByRole("alert")).toHaveTextContent("机器离线");
  expect(button).toBeEnabled();
  expect(mark).toHaveBeenCalledTimes(1);
});

it("keeps a Thread that was put aside out of the list, and shows it under 待做", async () => {
  const thread = demo.threads().find(t => !t.parentThreadId && t.role !== "project" && !t.running && t.waiting.length === 0 && !t.archived)!;
  const all = demo.threads.bind(demo);
  vi.spyOn(demo, "subtasks").mockReturnValue([]);
  const { lastPreview: _, result: __, ...bare } = thread;
  vi.spyOn(demo, "threads").mockImplementation(() =>
    all().map(t => (t.id === thread.id ? { ...bare, badge: null, messageCount: 0, workStatus: { value: "todo" as const, at: Date.now() } } : t)));
  render(<App initialSource={demo} />);
  fireEvent.click(screen.getAllByTestId(/^thread-row:/).find(row => row.dataset.testid !== `thread-row:${thread.id}`)!);
  expect(screen.queryByTestId(`thread-row:${thread.id}`)).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("sidebar-status:todo"));
  await waitFor(() => expect(screen.getAllByTestId(/^thread-row:/).map(row => row.dataset.testid)).toEqual([`thread-row:${thread.id}`]));
});

it("opens again on the project page that was open", () => {
  openTasks();
  fireEvent.click(screen.getByTestId("project-tab:context"));
  expect(screen.getByTestId("project-context")).toBeInTheDocument();
  cleanup();
  render(<App initialSource={demo} />);
  expect(screen.getByTestId("project-context")).toBeInTheDocument();
  expect(screen.getByTestId(`project-row:${BOSUN}`)).toHaveAttribute("aria-current", "page");
});
