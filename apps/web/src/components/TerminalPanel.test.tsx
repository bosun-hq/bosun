import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, toolRunOf, type TerminalSink, type ThreadSnapshot, type TimelineItem } from "@bosun/client-core";
import type { ItemStatus } from "@bosun/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { NO_PROJECT_TERMINAL, Terminals } from "../state/terminals.ts";
import { TerminalDock, TerminalView } from "./TerminalPanel.tsx";

const surfaces = vi.hoisted(() => [] as { text: string; input: (text: string) => void }[]);
vi.mock("./terminal-surface.ts", () => ({
  openTerminalSurface: (_: HTMLElement, on: { input: (bytes: Uint8Array) => void }) => {
    const surface = { text: "", input: (text: string) => on.input(new TextEncoder().encode(text)) };
    surfaces.push(surface);
    const sink: TerminalSink = {
      write: bytes => { surface.text += new TextDecoder().decode(bytes); },
      gap: () => {},
      reset: () => { surface.text = ""; },
    };
    return { sink, size: { cols: 80, rows: 24 }, focus: () => {}, dispose: () => {} };
  },
}));

afterEach(() => {
  cleanup();
  surfaces.length = 0;
});

function setup() {
  const source = new DemoDataSource();
  const terminals = new Terminals(source);
  const snapshot = source.threads().map(({ id }) => source.thread(id)!).find(({ summary }) => terminals.of(summary) && summary.location.machineId === source.machines()[0]!.id)!;
  return { source, terminals, snapshot, tabs: terminals.of(snapshot.summary)! };
}

test("the dock opens a terminal, takes input, and closes with its last tab", async () => {
  const { terminals, snapshot, tabs } = setup();
  const onClose = vi.fn();
  render(<TerminalDock terminals={terminals} snapshot={snapshot} onClose={onClose} />);
  await waitFor(() => expect(surfaces[0]?.text).toContain("(main)"));
  act(() => surfaces[0]!.input("pwd\r"));
  expect(surfaces[0]!.text).toContain("/Users/demo/work/pay-gateway");

  fireEvent.click(screen.getByTestId("terminal-add"));
  expect(screen.getByRole("button", { name: "Terminal 2" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "关闭 Terminal 2" }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "关闭 Terminal" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(tabs.getSnapshot().tabs).toEqual([]);
});

test("a hidden terminal goes on, and shows what it said when it comes back", async () => {
  const { tabs } = setup();
  const first = render(<TerminalView tabs={tabs} onClose={() => {}} />);
  await waitFor(() => expect(surfaces[0]?.text).toContain("(main)"));
  act(() => surfaces[0]!.input("echo hi\r"));
  first.unmount();
  expect(tabs.getSnapshot()).toMatchObject({ panelVisible: false, tabs: [{ state: "live" }] });
  render(<TerminalView tabs={tabs} onClose={() => {}} />);
  await waitFor(() => expect(surfaces[1]?.text).toContain("echo hi"));
  expect(tabs.getSnapshot().tabs).toHaveLength(1);
});

test("the dock still lists what the agent ran", async () => {
  const { terminals, snapshot } = setup();
  render(<TerminalDock terminals={terminals} snapshot={snapshot} onClose={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "智能体运行过的命令" }));
  expect(screen.getByTestId("terminal-log")).toBeInTheDocument();
});

test("a machine that doesn't allow terminals says so, and offers no tab", async () => {
  const { source, snapshot } = setup();
  await source.setTerminalsAllowed(snapshot.summary.location.machineId, false);
  render(<TerminalDock terminals={new Terminals(source)} snapshot={snapshot} onClose={() => {}} />);
  expect(screen.getByTestId("terminal-unavailable")).toHaveTextContent("允许从客户端打开终端");
  expect(screen.queryByTestId("terminal-add")).toBeNull();
  expect(screen.getByTestId("terminal-log")).toBeInTheDocument();
});

const withoutProjectOf = (snapshot: ThreadSnapshot): ThreadSnapshot => {
  const { projectId: _, ...location } = snapshot.summary.location;
  return { ...snapshot, summary: { ...snapshot.summary, location: { ...location, workspaceMode: "scratch", path: "" } } };
};

test("a thread that is now without a project gets no terminal that was kept for it, and a project thread gets a new one", async () => {
  const { source, terminals, snapshot, tabs } = setup();
  const scratch = withoutProjectOf(snapshot);
  expect(terminals.offered(scratch.summary)).toBe(false);
  expect(terminals.of(scratch.summary)).toBeUndefined();
  await Promise.resolve();
  expect(tabs.add()).toEqual({ ok: false, reason: "disposed" });
  const again = terminals.of(snapshot.summary);
  expect(again).toBeDefined();
  expect(again).not.toBe(tabs);
  // A machine that is only offline keeps its terminals, to connect again.
  source.machines().find(({ id }) => id === snapshot.summary.location.machineId)!.online = false;
  expect(terminals.of(snapshot.summary)).toBe(again);
  terminals.dispose();
});

test("the panel of a thread without a project says that it only shows the history, not to change a permission", () => {
  const { terminals, snapshot } = setup();
  const scratch = withoutProjectOf(snapshot);
  render(<TerminalDock terminals={terminals} snapshot={scratch} onClose={() => {}} />);
  const why = screen.getByTestId("terminal-unavailable").textContent ?? "";
  expect(why).toBe(NO_PROJECT_TERMINAL);
  expect(why).not.toMatch(/权限|这个线程不能打开终端/);
  expect(screen.queryByTestId("terminal-add")).toBeNull();
  expect(screen.queryByTestId("terminal-view")).toBeNull();
  expect(screen.getByTestId("terminal-log")).toBeInTheDocument();
  terminals.dispose();
});

test("the history shows only real commands, as they were typed, and how each ended", () => {
  const { terminals, snapshot } = setup();
  const heredoc = "python3 - <<'EOF'\nimport sys\nfor arg in sys.argv:\n    print(arg)\nEOF";
  const run = (item: string, status: ItemStatus, data: Record<string, unknown>) =>
    toolRunOf({ item, kind: "command", status, data: { command: "true", ...data } }, 1)!;
  const items: TimelineItem[] = [
    run("c_heredoc", "completed", { command: heredoc, exitCode: 0, output: "-" }),
    toolRunOf({ item: "c_search", kind: "tool_call", status: "completed", data: { server: "catalog", name: "catalog_search", input: { query: "shoes", limit: 5 }, output: "[]" } }, 1)!,
    run("c_long", "completed", { command: `echo ${"x".repeat(600)}`, exitCode: 0 }),
    run("c_exit", "failed", { exitCode: 2, output: "boom" }),
    run("c_declined", "declined", {}),
    run("c_interrupted", "interrupted", {}),
    run("c_failed", "failed", {}),
    run("c_cut", "completed", { exitCode: 0, output: "first lines", outputTruncated: true }),
    run("c_running", "running", {}),
    run("c_none", "completed", { command: "rg foo", exitCode: 1, commandActions: [{ type: "search", command: "rg foo" }], outputBytes: 0 }),
  ];
  render(<TerminalDock terminals={undefined} snapshot={{ ...snapshot, items }} onClose={() => {}} />);
  const log = screen.getByTestId("terminal-log");
  expect(log.textContent).not.toContain("shoes");
  expect(screen.queryByTestId("terminal-log-entry:c_search:0")).toBeNull();
  const entry = (id: string) => screen.getByTestId(`terminal-log-entry:${id}:0`);
  const command = entry("c_heredoc").querySelector("pre.terminal-log__command")!;
  expect(command.textContent).toContain("\nfor arg in sys.argv:\n    print(arg)\nEOF");
  expect(command.textContent!.startsWith("$ python3 - <<'EOF'\n")).toBe(true);
  expect(entry("c_long").querySelector("pre.terminal-log__command")).not.toBeNull();
  expect(entry("c_exit").textContent).toContain("退出码 2");
  expect(entry("c_declined").textContent).toContain("已拒绝，没有运行");
  expect(entry("c_interrupted").textContent).toContain("已中断");
  expect(entry("c_failed").textContent).toContain("失败，没有退出码");
  expect(entry("c_cut").textContent).toContain("输出已截断");
  expect(entry("c_running").textContent).toContain("进行中，尚未结束");
  // Finding nothing is no failure, and a command that went well says nothing more.
  expect(entry("c_none").querySelector(".terminal-log__exit")).toBeNull();
  expect(entry("c_heredoc").querySelector(".terminal-log__exit, .terminal-log__note")).toBeNull();
  terminals.dispose();
});

test("a machine that went offline gives a reason and another try", async () => {
  const { source, terminals, snapshot, tabs } = setup();
  source.machines().find(({ id }) => id === snapshot.summary.location.machineId)!.online = false;
  render(<TerminalView tabs={tabs} onClose={() => {}} />);
  expect(await screen.findByTestId("terminal-status")).toHaveTextContent("机器离线，暂时无法打开终端");
  source.machines().find(({ id }) => id === snapshot.summary.location.machineId)!.online = true;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(surfaces[0]?.text).toContain("(main)"));
  terminals.dispose();
});
