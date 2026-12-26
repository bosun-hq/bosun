import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, forkPoints } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { ForkUncertainCard } from "./components/Fork.tsx";

const THREAD = "thr_mobile_tabs";
let demo: DemoDataSource;
let first: string;
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

beforeEach(() => {
  demo = new DemoDataSource();
  window.innerWidth = 1280;
  const { items, summary } = demo.thread(THREAD)!;
  first = [...forkPoints(items, summary.running)].find(([, point]) => point.kind === "message")![0];
  render(<App initialSource={demo} />);
  click(`thread-row:${THREAD}`);
});

it("starts a thread again from a message, whose text waits in the composer", async () => {
  const forked = vi.spyOn(demo, "forkThread");
  const text = demo.thread(THREAD)!.items.find(item => item.id === first) as { md: string };
  click(`msg-restart:${first}`);
  expect(screen.getByTestId("fork-kept")).toHaveTextContent("保留前 0 轮");
  expect(screen.getByTestId("fork-method")).toHaveTextContent("空白");
  click("fork-choice:approval_required");
  click("fork-choice:main");
  click("fork-archive");
  click("fork-confirm");
  await waitFor(() => expect(screen.getByTestId("forked-from")).toBeInTheDocument());
  expect(forked).toHaveBeenCalledWith({ threadId: THREAD, item: first, mode: "approval_required", workspace: "shared" });
  expect(screen.getByTestId("composer-input")).toHaveValue(text.md);
  await waitFor(() => expect(demo.thread(THREAD)!.summary.archived).toBe(true));
  click("forked-from-open");
  expect(screen.getByTestId("thread-screen")).toHaveAttribute("data-thread-id", THREAD);
});

it("keeps the dialog open and says why when the machine refuses", async () => {
  demo.forkThread = () => Promise.reject(new ProtocolError("stale_runtime", "x"));
  click(`msg-fork:${first}`);
  expect(screen.queryByTestId("fork-archive")).toBeNull();
  click("fork-confirm");
  expect(await screen.findByText("原线程的运行时刚刚变化了，请重新打开分叉。")).toBeInTheDocument();
  expect(screen.getByTestId("fork-confirm")).toBeEnabled();
});

it("forks from the last answer in the menu of the thread", () => {
  fireEvent.contextMenu(screen.getByTestId(`thread-row-shell:${THREAD}`));
  click("thread-fork-btn");
  expect(within(screen.getByTestId("fork-sheet")).getByRole("heading")).toHaveTextContent("从这里分叉");
});

it("offers nothing where the machine cannot fork", () => {
  const machines = demo.machines().map(({ supportsFork: _, ...machine }) => machine);
  demo.machines = () => machines;
  fireEvent.contextMenu(screen.getByTestId(`thread-row-shell:${THREAD}`));
  expect(screen.queryByTestId("thread-fork-btn")).toBeNull();
});

it("asks once what to do with an excerpt that may not have arrived", async () => {
  const onSettle = vi.fn(async () => {});
  const item = { kind: "notice", id: "n", tone: "warning", title: "", body: "", ts: 1 } as const;
  const { rerender } = render(<ForkUncertainCard item={item} settled={false} onSettle={onSettle} />);
  click("fork-without");
  await waitFor(() => expect(onSettle).toHaveBeenCalledWith("without"));
  rerender(<ForkUncertainCard item={item} settled onSettle={onSettle} />);
  expect(screen.queryByTestId("fork-resend")).toBeNull();
});
