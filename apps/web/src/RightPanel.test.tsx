import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { usePanelOpeners } from "./components/RightPanel.tsx";
import {
  activeTab, CLOSED_PANEL, closeTab, focusTab, hidePanel, openTab, showLauncher, showsLauncher, tabKey, toggleExpanded, togglePanel,
  type PanelLayout,
} from "./state/right-panel.ts";

const threadId = "thr_web_push";
const keys = (layout: PanelLayout) => layout.tabs.map(tabKey);

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

const start = (width = 1440) => {
  setViewport(width);
  render(<App initialSource={new DemoDataSource()} />);
  fireEvent.click(screen.getByTestId(`thread-row:${threadId}`));
};
const open = (kind: string) => {
  fireEvent.click(screen.getByTestId("split-pane-add"));
  fireEvent.click(screen.getByTestId(`launcher:${kind}`));
};
const pane = () => screen.getByTestId("desktop-split-pane");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the layout of the panel", () => {
  const three = openTab(openTab(openTab(CLOSED_PANEL, { kind: "diff", threadId }), { kind: "subtasks" }), { kind: "artifacts" });

  it("keeps one tab for each view and gives it the new target", () => {
    const again = openTab(three, { kind: "diff", threadId, path: "src/a.ts" });
    expect(keys(again)).toEqual(["diff", "subtasks", "artifacts"]);
    expect(activeTab(again)).toMatchObject({ kind: "diff", path: "src/a.ts" });
  });

  it("moves to the neighbour of a closed tab and closes with the last one", () => {
    expect(closeTab(focusTab(three, "subtasks")).active).toBe("artifacts");
    expect(closeTab(three).active).toBe("subtasks");
    expect(closeTab(three, "diff").active).toBe("artifacts");
    expect(closeTab(closeTab(closeTab(three)))).toEqual(CLOSED_PANEL);
  });

  it("remembers its tabs while it is hidden, but not that it filled the window", () => {
    const back = togglePanel(hidePanel(toggleExpanded(three)));
    expect(back).toMatchObject({ open: true, active: "artifacts", expanded: false });
    expect(keys(back)).toHaveLength(3);
  });

  it("shows the launcher without a tab, and over the tabs when it is asked for", () => {
    expect(showsLauncher(togglePanel(CLOSED_PANEL))).toBe(true);
    expect(showsLauncher(three)).toBe(false);
    expect(showsLauncher(showLauncher(three))).toBe(true);
    expect(showsLauncher(focusTab(showLauncher(three), "diff"))).toBe(false);
  });
});

it("opens on the launcher, and a single key opens a view unless something is being typed", () => {
  start();
  fireEvent.click(screen.getByTestId("toggle-split"));
  expect(screen.getByTestId("launcher")).toHaveTextContent("打开面板");
  fireEvent.keyDown(screen.getAllByTestId("composer-input")[0]!, { key: "d" });
  fireEvent.keyDown(document.body, { key: "d", metaKey: true });
  expect(screen.queryByTestId("split-pane-tab:diff")).not.toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: "d" });
  expect(screen.getByTestId("split-pane-tab:diff")).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByTestId("launcher")).not.toBeInTheDocument();
});

it("moves between tabs with the arrow keys and closes them with the keyboard and the pointer", () => {
  start();
  fireEvent.click(screen.getByTestId("toggle-split"));
  for (const kind of ["diff", "subtasks", "artifacts"]) open(kind);
  const strip = within(screen.getByTestId("split-pane-tabs"));
  const tab = (key: string) => strip.getByTestId(`split-pane-tab:${key}`);
  fireEvent.keyDown(tab("artifacts"), { key: "ArrowRight" });
  expect(tab("diff")).toHaveAttribute("aria-selected", "true");
  expect(tab("diff")).toHaveFocus();
  fireEvent.keyDown(tab("diff"), { key: "Delete" });
  expect(strip.queryByTestId("split-pane-tab:diff")).not.toBeInTheDocument();
  expect(tab("subtasks")).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByTestId("split-pane-tab-close:artifacts"));
  fireEvent.keyDown(window, { key: "w", metaKey: true });
  expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
});

it("fills the main area and gives it back when the thread is needed", () => {
  start();
  fireEvent.click(screen.getByTestId("toggle-split"));
  fireEvent.click(screen.getByTestId("split-pane-expand"));
  expect(pane()).toHaveClass("bosun-split-pane--expanded");
  expect(screen.getByTestId("composer-input")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "还原右栏" }));
  expect(pane()).not.toHaveClass("bosun-split-pane--expanded");
  fireEvent.click(screen.getByTestId("split-pane-expand"));
  fireEvent.keyDown(window, { key: "f", metaKey: true });
  expect(pane()).not.toHaveClass("bosun-split-pane--expanded");
});

it("changes its width within limits and remembers it", () => {
  start();
  fireEvent.click(screen.getByTestId("toggle-split"));
  const edge = screen.getByTestId("split-pane-edge");
  expect(edge).toHaveAttribute("aria-valuenow", "440");
  fireEvent.keyDown(edge, { key: "ArrowLeft" });
  expect(edge).toHaveAttribute("aria-valuenow", "456");
  fireEvent.pointerDown(edge, { button: 0, clientX: 800 });
  fireEvent.pointerMove(edge, { clientX: 100 });
  fireEvent.pointerUp(edge);
  expect(edge).toHaveAttribute("aria-valuenow", "680");
  fireEvent.click(screen.getByTestId("split-pane-close-btn"));
  fireEvent.click(screen.getByTestId("toggle-split"));
  expect(screen.getByTestId("split-pane-edge")).toHaveAttribute("aria-valuenow", "680");
});

it("covers the thread in a narrow window, and a press beside it closes it", () => {
  start(1024);
  fireEvent.click(screen.getByTestId("toggle-split"));
  expect(pane()).toHaveClass("bosun-split-pane--drawer");
  expect(screen.queryByTestId("split-pane-expand")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("split-scrim"));
  expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
});

it("offers no opener outside of the panel's window", () => {
  const seen = vi.fn();
  const Probe = () => { seen(usePanelOpeners()); return null; };
  render(<Probe />);
  expect(seen).toHaveBeenCalledWith({});
});
