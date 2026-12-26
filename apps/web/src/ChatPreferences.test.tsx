import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DemoDataSource, type TimelineItem } from "@bosun/client-core";
import { beforeEach, expect, it } from "vitest";
import { waitingOf } from "./components/sidebar-model.ts";
import { App } from "./App.tsx";
import { promptsOf } from "./components/PromptNav.tsx";
import { windowTitle } from "./state/useWindowStatus.ts";
import { filterToolSteps } from "./timeline/work.ts";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
});

const step = (id: string, status: string, diff = false) => ({ id, status, kind: "shell", title: id, duration: "", ...(diff && { diff: { path: "a" } }) });
const run = { kind: "tool_run", id: "r", summary: "", ts: 1, steps: [step("good", "ok"), step("bad", "failed"), step("now", "running"), step("edit", "ok", true)] } as unknown as TimelineItem;
const left = (show: "all" | "failures" | "focus") => filterToolSteps([run], show).flatMap(item => (item.kind === "tool_run" ? item.steps.map(s => s.id) : []));

it("hides commands as the settings say, and never a file change", () => {
  expect(left("all")).toEqual(["good", "bad", "now", "edit"]);
  expect(left("failures")).toEqual(["bad", "now", "edit"]);
  expect(left("focus")).toEqual(["edit"]);
});

it("marks the prompt that something waits after, and leaves out results of subtasks", () => {
  const items = [
    { kind: "user", id: "1", md: "a", ts: 1 },
    { kind: "approval", id: "x", state: "pending" },
    { kind: "user", id: "2", md: "result", ts: 2, subtaskResult: { taskId: "t", failed: false } },
    { kind: "user", id: "3", md: "b", ts: 3 },
  ] as unknown as TimelineItem[];
  expect(promptsOf(items).map(prompt => [prompt.id, prompt.waiting])).toEqual([["1", true], ["3", false]]);
});

it("puts the open thread or the state in the window title", () => {
  const source = new DemoDataSource();
  const thread = source.threads()[0]!;
  expect(windowTitle(source, thread.id, false)).toBe(`${thread.title} · Bosun`);
  expect(windowTitle(source, thread.id, true)).toBe(`Bosun · 等你处理 · ${waitingOf(source).length}`);
  expect(windowTitle(Object.assign(source, { connection: () => "offline" }), null, true)).toBe("Bosun · 离线");
  Object.assign(source, { connection: () => "connected", attentionItems: () => [], threads: () => [thread] });
  thread.running = true;
  expect(windowTitle(source, thread.id, true)).toBe("Bosun · 运行中");
  thread.running = false;
  expect(windowTitle(source, thread.id, true)).toBe(`${thread.title} · Bosun`);
  expect(windowTitle(source, null, true)).toBe("Bosun");
});

it("keeps the chat settings, and puts them back without the ones of other pages", async () => {
  render(<App initialSource={new DemoDataSource()} initialSignedIn />);
  await act(async () => {});
  fireEvent.keyDown(window, { key: ",", metaKey: true });
  const checked = (id: string) => screen.getByTestId(id).getAttribute("aria-checked");
  fireEvent.click(screen.getByTestId("chat-setting:showExecutionLocation"));
  expect(checked("chat-setting:showExecutionLocation")).toBe("false");
  fireEvent.click(screen.getByTestId("settings-nav:general"));
  fireEvent.click(screen.getByTestId("chat-setting:windowTitle"));
  expect(document.title).toContain("等你处理");
  fireEvent.click(screen.getByTestId("settings-nav:chat"));
  fireEvent.click(screen.getByTestId("settings-reset"));
  expect(checked("chat-setting:showExecutionLocation")).toBe("true");
  expect(JSON.parse(localStorage.getItem("bosun.web.ui-prefs.v1")!).chat).toMatchObject({ executionLocation: true, statusInTitle: true });
});

it("keeps the sidebar hidden", async () => {
  const open = async () => {
    render(<App initialSource={new DemoDataSource()} initialSignedIn />);
    await act(async () => {});
  };
  await open();
  expect(screen.getByTestId("desktop-sidebar")).toBeInTheDocument();
  fireEvent.keyDown(window, { key: "b", metaKey: true });
  expect(screen.queryByTestId("desktop-sidebar")).toBeNull();
  cleanup();
  await open();
  expect(screen.queryByTestId("desktop-sidebar")).toBeNull();
});

it("opens the model menu with its key", async () => {
  render(<App initialSource={new DemoDataSource()} initialSignedIn />);
  await act(async () => {});
  fireEvent.keyDown(window, { key: ".", metaKey: true });
  expect(await screen.findByTestId("model-picker")).toBeInTheDocument();
});

it("closes one menu of the composer when another opens, also without a mouse press", async () => {
  render(<App initialSource={new DemoDataSource()} initialSignedIn />);
  await act(async () => {});
  fireEvent.click(screen.getByTestId("mode-trigger"));
  expect(screen.getByTestId("mode-trigger")).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(window, { key: ".", metaKey: true });
  await screen.findByTestId("model-picker");
  expect(screen.getByTestId("mode-trigger")).toHaveAttribute("aria-expanded", "false");
});
