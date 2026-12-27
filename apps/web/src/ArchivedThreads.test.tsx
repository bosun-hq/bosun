// The archived sessions in the list: they open like any other, and their section closes when the person says so.
import { DemoDataSource } from "@bosun/client-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

const TITLES = ["Hello 识别一下", "Hello", "[BOSUN-015] Bosun 0.1.5 桌面端"];

let demo: DemoDataSource;
let ids: string[];
const setWidth = (value: number) => Object.defineProperty(window, "innerWidth", { value, writable: true, configurable: true });
const open = () => act(async () => { render(<App initialSource={demo} />); });
const row = (id: string) => screen.getByTestId(`thread-row:${id}`);
const head = () => screen.getByTestId("toggle-archived-threads");
const isOpen = (id: string) => document.querySelector(`[data-thread-id="${id}"]`) !== null;

beforeEach(async () => {
  setWidth(1280);
  localStorage.clear();
  sessionStorage.clear();
  demo = new DemoDataSource();
  ids = demo.threads().filter(t => !t.parentThreadId && t.role !== "project").slice(0, 3).map(t => t.id);
  expect(ids).toHaveLength(3);
  for (const [n, id] of ids.entries()) {
    await demo.setThreadTitle(id, TITLES[n]!);
    await demo.setThreadArchived(id, true);
  }
});
afterEach(() => {
  cleanup();
  demo.close();
  vi.restoreAllMocks();
});

it("opens every archived session, with a click and with the keyboard", async () => {
  await open();
  fireEvent.click(head());
  for (const press of [(id: string) => fireEvent.click(row(id)), (id: string) => fireEvent.keyDown(row(id), { key: "Enter" })]) {
    for (const id of ids) {
      press(id);
      expect(isOpen(id)).toBe(true);
      expect(ids.filter(other => row(other).getAttribute("aria-current") === "page")).toEqual([id]);
    }
  }
});

it("closes the section while one of its sessions is open, and shows the row of the next one that opens", async () => {
  await open();
  fireEvent.click(head());
  fireEvent.click(row(ids[1]!));
  expect(head()).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(head());
  expect(head()).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId(`thread-row:${ids[1]}`)).toBeNull();
  // What is open stays open, and news does not open the section again.
  expect(isOpen(ids[1]!)).toBe(true);
  await act(async () => { await demo.setThreadPinned(ids[0]!, true); });
  expect(head()).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(head());
  expect(row(ids[1]!)).toHaveAttribute("aria-current", "page");
  // The filter menu has the same switch.
  fireEvent.click(screen.getByTestId("sidebar-filter-options"));
  fireEvent.click(screen.getByTestId("sidebar-show-archived"));
  expect(head()).toHaveAttribute("aria-expanded", "false");
  // Opened from elsewhere, a session shows where it is.
  fireEvent.click(screen.getByTestId("nav-back"));
  fireEvent.click(head());
  fireEvent.click(row(ids[2]!));
  expect(row(ids[2]!)).toHaveAttribute("aria-current", "page");
});

it("remembers after a restart that the section is open, or closed over the open session", async () => {
  const restart = () => { cleanup(); return open(); };
  await open();
  fireEvent.click(head());
  await restart();
  expect(head()).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(row(ids[1]!));
  fireEvent.click(head());
  await restart();
  expect(isOpen(ids[1]!)).toBe(true);
  expect(head()).toHaveAttribute("aria-expanded", "false");
});

it("takes a session out of the archive from the menu of its row", async () => {
  await open();
  fireEvent.click(head());
  const shell = row(ids[2]!).parentElement!;
  fireEvent.click(within(shell).getByRole("button", { name: /更多操作/ }));
  fireEvent.click(screen.getByTestId("thread-archive-btn"));
  await waitFor(() => expect(demo.thread(ids[2]!)!.summary.archived).toBe(false));
  expect(head()).toHaveTextContent("已归档 · 2");
});

it("has one background for a row and its button", () => {
  const css = readFileSync(resolve(__dirname, "styles/app.css"), "utf8");
  const painted = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector, body]) =>
    /\bbackground/.test(body!.replace(/transition:[^;]*;/g, "")) && /\.bosun-sidebar-thread(--[\w-]+)?(:[\w-]+)?\s*$/.test(selector!.trim()));
  expect(painted.map(([, selector]) => selector!.trim())).toEqual([]);
});

it("keeps the archived list on a phone after a session was open", async () => {
  setWidth(390);
  await open();
  fireEvent.click(head());
  for (const id of ids) {
    fireEvent.click(row(id));
    expect(isOpen(id)).toBe(true);
    fireEvent.click(screen.getByTestId("thread-back-btn"));
    expect(head()).toHaveAttribute("aria-pressed", "true");
  }
  fireEvent.click(screen.getByTestId("home-filter:all"));
  expect(screen.queryByTestId(`thread-row:${ids[0]}`)).toBeNull();
});
