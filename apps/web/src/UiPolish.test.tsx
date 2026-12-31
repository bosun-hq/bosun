import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { buildProjectHomes, DemoDataSource, type Machine, type ThreadId } from "@bosun/client-core";
import { App } from "./App.tsx";
import { MarkdownBody } from "./components/MarkdownBody.tsx";
import { AssistantMessage } from "./components/Messages.tsx";
import { buildSidebarGroups, hiddenProjectIds, isHiddenProject } from "./components/sidebar-model.ts";
import { MessageLinksContext } from "./markdown/context.ts";

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

function readCss(name: string): string {
  return readFileSync(resolve(import.meta.dirname, "styles", name), "utf8");
}

let demo: DemoDataSource;

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.bosunResizing;
  demo = new DemoDataSource();
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.bosunResizing;
  window.localStorage.clear();
  demo.close();
  vi.restoreAllMocks();
});

describe("sidebar project hiding and extra checkout indicator", () => {
  it("marks an empty second checkout of the same remote on one machine without auto-hiding empty projects", () => {
    const machines = demo.machines().map<Machine>(m =>
      m.id === "dev_macbook_pro"
        ? {
            ...m,
            projects: [
              ...m.projects,
              {
                id: "prj_bosun_wt",
                name: "bosun-worktree-demo",
                path: "/Users/dev/bosun-worktree-demo",
                remote: "github.com/bosun-hq/bosun",
              },
              {
                id: "prj_ordinary_empty",
                name: "ordinary-empty",
                path: "/Users/dev/ordinary-empty",
              },
            ],
          }
        : m,
    );
    const groups = buildSidebarGroups({
      threads: demo.threads().filter(t => !t.archived && !t.parentThreadId),
      machines,
      subtasksByParent: new Map(),
      filter: { query: "", machineId: null, status: "all", groupBy: "project" },
      expandedGroups: new Set(),
      selectedId: null,
    });

    const extra = groups.find(g => g.name === "bosun-worktree-demo");
    const ordinary = groups.find(g => g.name === "ordinary-empty");
    expect(extra).toBeDefined();
    expect(extra!.secondLine).toContain("同仓库工作目录");
    // Ordinary empty projects stay visible and are never mislabelled as duplicate checkouts.
    expect(ordinary).toBeDefined();
    expect(ordinary!.secondLine).not.toContain("同仓库工作目录");
  });

  it("lets the user safely hide and restore a sidebar project without unregistering it or hiding search results", () => {
    setViewport(1440);
    const baseMachines = demo.machines();
    const withWorktree = baseMachines.map<Machine>(m =>
      m.id === "dev_macbook_pro"
        ? {
            ...m,
            projects: [
              ...m.projects,
              {
                id: "prj_bosun_wt",
                name: "bosun-worktree-demo",
                path: "/Users/dev/bosun-worktree-demo",
                remote: "github.com/bosun-hq/bosun",
              },
            ],
          }
        : m,
    );
    const source = Object.assign(Object.create(Object.getPrototypeOf(demo)), demo, {
      machines: () => withWorktree,
    });

    const key = "remote:github.com/bosun-hq/bosun#bosun-worktree-demo";
    render(<App initialSource={source} />);
    expect(screen.getByTestId(`thread-group:${key}`)).toBeInTheDocument();

    // Hide from sidebar (local preference only, project stays registered).
    fireEvent.click(screen.getByTestId(`hide-project:${key}`));
    expect(screen.queryByTestId(`thread-group:${key}`)).not.toBeInTheDocument();
    expect(screen.getByTestId("toggle-hidden-projects")).toHaveTextContent("已隐藏项目 · 1");

    // Searching still finds hidden projects.
    fireEvent.change(screen.getByTestId("thread-search"), { target: { value: "bosun-worktree-demo" } });
    expect(screen.getByTestId(`thread-group:${key}`)).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("thread-search"), { target: { value: "" } });
    expect(screen.queryByTestId(`thread-group:${key}`)).not.toBeInTheDocument();

    // Expand hidden section and restore with one click.
    fireEvent.click(screen.getByTestId("toggle-hidden-projects"));
    const hiddenRow = screen.getByTestId(`hidden-project-row:${key}`);
    expect(hiddenRow).toHaveTextContent("bosun-worktree-demo");
    fireEvent.click(within(hiddenRow).getByTestId(`unhide-project:${key}`));
    expect(screen.getByTestId(`thread-group:${key}`)).toBeInTheDocument();
    expect(screen.queryByTestId("toggle-hidden-projects")).not.toBeInTheDocument();
  });
});

describe("what stays hidden", () => {
  const machine = (id: string, projects: Machine["projects"]): Machine => ({ ...demo.machines()[0]!, id, projects });
  const dir = (id: string, name: string, remote?: string) => ({ id, name, path: `/dev/${id}`, ...(remote ? { remote } : {}) });
  const homesOf = (...machines: Machine[]) => buildProjectHomes(machines, []).list;
  const remote = "github.com/acme/app";

  it("keeps a project hidden when a worktree of its repository appears and changes the project's key", () => {
    const [before] = homesOf(machine("a", [dir("p1", "app", remote)]));
    const hidden = new Set(hiddenProjectIds(before!));
    const after = homesOf(machine("a", [dir("p1", "app", remote), dir("p2", "app-wt", remote)]));
    expect(after.find(h => h.name === "app")!.key).not.toBe(before!.key);
    expect(after.filter(h => isHiddenProject(h, hidden)).map(h => h.name)).toEqual(["app"]);
  });

  it("keeps a repository hidden when another machine gets a checkout, or its machine is added again", () => {
    const [before] = homesOf(machine("a", [dir("p1", "app", remote)]));
    const hidden = new Set(hiddenProjectIds(before!));
    expect(homesOf(machine("a", [dir("p1", "app", remote)]), machine("b", [dir("p7", "app", remote)])).map(h => isHiddenProject(h, hidden))).toEqual([true]);
    expect(homesOf(machine("c", [dir("p1", "app", remote)])).map(h => isHiddenProject(h, hidden))).toEqual([true]);
  });

  it("does not hide another directory that later gets the same key", () => {
    const [before] = homesOf(machine("a", [dir("p1", "tmp")]));
    const hidden = new Set(hiddenProjectIds(before!));
    const [other] = homesOf(machine("b", [dir("p9", "tmp")]));
    expect(other!.key).toBe(before!.key);
    expect(isHiddenProject(other!, hidden)).toBe(false);
  });

  it("shows the sessions of a hidden project under a state filter", () => {
    setViewport(1440);
    render(<App initialSource={demo} />);
    const key = "project:inference-engine";
    fireEvent.click(screen.getByTestId(`hide-project:${key}`));
    expect(screen.queryByTestId(`thread-group:${key}`)).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("sidebar-status-rail")).getByText("待跟进"));
    expect(screen.getByTestId(`thread-group:${key}`)).toBeInTheDocument();
  });
});

describe("timeline dots, markdown lists, scrollbars, split divider, and link cursors", () => {
  it("omits the stray floating msg-live dot on streaming assistant messages while preserving semantic markdown lists", () => {
    const { container } = render(
      <AssistantMessage
        item={{ kind: "assistant", id: "a1", md: "正在检查：\n- 第一项\n- 第二项\n\n1. 步骤一\n2. 步骤二", ts: 1, streaming: true }}
        live
        footer={false}
        open
        last
      />,
    );
    expect(container.querySelector(".msg-live")).toBeNull();
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("applies clean split-mode joining, cross-panel resize cursor lock, and Escape/cancel cleanup", () => {
    setViewport(1440);
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("toggle-split"));

    const row = document.querySelector(".bosun-desktop-workspace-row");
    expect(row).toHaveClass("bosun-desktop-workspace-row--split");

    const edge = screen.getByTestId("split-pane-edge");
    expect(edge).toHaveAttribute("aria-valuenow", "440");

    // Start dragging -> global resize cursor lock active.
    fireEvent.pointerDown(edge, { button: 0, clientX: 800 });
    expect(document.documentElement.dataset.bosunResizing).toBe("col");
    fireEvent.pointerMove(edge, { clientX: 700 });
    expect(edge).toHaveAttribute("aria-valuenow", "540");

    // Pressing Escape cancels the drag, restores pre-drag width, and clears global cursor lock.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.documentElement.dataset.bosunResizing).toBeUndefined();
    expect(edge).toHaveAttribute("aria-valuenow", "440");

    // Normal pointerCancel also clears global cursor lock.
    fireEvent.pointerDown(edge, { button: 0, clientX: 800 });
    expect(document.documentElement.dataset.bosunResizing).toBe("col");
    fireEvent.pointerCancel(edge);
    expect(document.documentElement.dataset.bosunResizing).toBeUndefined();
  });

  it("renders clickable external, file, and thread links as interactive .md-link controls and inert links separately", () => {
    const openFile = vi.fn();
    const openThread = vi.fn();
    const { container } = render(
      <MessageLinksContext.Provider
        value={{
          openFile,
          openThread,
          pictures: {
            source: demo,
            threadId: "thr_web_push" as ThreadId,
            projectRoot: "/repo",
            scratch: false,
            machine: "Mac",
            reach: "connected",
          },
        }}
      >
        <MarkdownBody markdown={"查看 [官网](https://example.com)、[`postgres.ts`](/repo/apps/api/src/postgres.ts#L10) 和 [子任务](bosun://thread/thr_123) 以及 [无效](javascript:alert(1))。"} />
      </MessageLinksContext.Provider>,
    );

    const external = container.querySelector('a.md-link[href="https://example.com/"]');
    const fileBtn = container.querySelector('button.md-link[data-href="/repo/apps/api/src/postgres.ts#L10"]');
    const threadBtn = container.querySelector('button.md-link[data-href="bosun://thread/thr_123"]');
    const inert = container.querySelector("span.md-link--inert");

    expect(external).toBeTruthy();
    expect(fileBtn).toBeTruthy();
    expect(threadBtn).toBeTruthy();
    expect(inert).toBeTruthy();

    fireEvent.click(fileBtn!);
    expect(openFile).toHaveBeenCalledWith("apps/api/src/postgres.ts", 10);
    fireEvent.click(threadBtn!);
    expect(openThread).toHaveBeenCalledWith("thr_123");
  });

  it("defines sleek scrollbar tokens, geometric markdown list dots, clean single divider, and pointer link CSS rules", () => {
    const tokens = readCss("tokens.css");
    const app = readCss("app.css");
    const rightPanel = readCss("right-panel.css");
    const timeline = readCss("timeline.css");
    const markdown = readCss("markdown.css");

    // Issue 3: light & dark scrollbar tokens, 10px hit area with transparent border padding-box pill, Firefox fallback, stable gutter
    expect(tokens.match(/--scrollbar-thumb:/g)).toHaveLength(2);
    expect(tokens.match(/--scrollbar-thumb-hover:/g)).toHaveLength(2);
    expect(tokens.match(/--scrollbar-thumb-active:/g)).toHaveLength(2);
    expect(app).toContain("*::-webkit-scrollbar");
    expect(app).toContain("background-clip: padding-box;");
    expect(app).toContain("@supports not selector(::-webkit-scrollbar)");
    expect(app).toContain("scrollbar-gutter: stable;");

    // Issue 2: no .msg-live rule, aligned 14px x 20px lead slots, geometric markdown bullets (no unicode '•')
    expect(timeline).not.toContain(".msg-live");
    expect(timeline).toContain(".work-run__lead { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 14px; height: 20px; }");
    expect(timeline).toContain(".work > .work-list .work-line { padding-left: 0; }");
    expect(markdown).not.toContain('content: "•"');
    expect(markdown).toContain(".md-body ul > li::before");

    // Issue 4: single hairline seam in split mode, global col-resize lock, pointer cursor on clickable links
    expect(rightPanel).toContain(".bosun-desktop-workspace-row--split");
    expect(rightPanel).toContain(':root[data-bosun-resizing="col"]');
    expect(rightPanel).toContain("cursor: col-resize !important;");
    expect(app).toContain("a[href] {\n  cursor: pointer;\n}");
    expect(markdown).toContain("a.md-link,\nbutton.md-link { cursor: pointer; }");
    expect(markdown).toContain(".md-link--inert { color: inherit; text-decoration-style: dotted; cursor: text; }");
  });
});
