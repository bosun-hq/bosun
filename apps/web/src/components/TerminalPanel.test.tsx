import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type TerminalSink } from "@bosun/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { Terminals } from "../state/terminals.ts";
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
