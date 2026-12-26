import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { DetailsPanel } from "./DetailsPanel.tsx";

function open(change: (snapshot: ThreadSnapshot) => void = () => {}, beside = true) {
  const source = new DemoDataSource();
  const snapshot = source.thread("thr_web_push")!;
  change(snapshot);
  const onClose = vi.fn();
  render(
    <DetailsPanel
      source={source}
      snapshot={snapshot}
      machine={null}
      subtasks={[]}
      beside={beside}
      onClose={onClose}
      onOpenMachineSettings={() => {}}
      onOpenThread={() => {}}
      onOpenArtifact={() => {}}
    />,
  );
  return onClose;
}

describe("thread details", () => {
  it("shows how full the context is and what the last run and the thread used", () => {
    open(s => { s.runUsage = [{ id: "a", ts: 1, input: 1000, cachedInput: 500, output: 100, costUsd: 0.1 }, { id: "b", ts: 2, input: 2000, cachedInput: 0, output: 50, costUsd: 0.25 }]; });
    expect(screen.getByTestId("details-context")).toHaveTextContent("上下文占用");
    const cost = within(screen.getByTestId("details-usage")).getByRole("row", { name: /费用 US/ });
    expect(cost).toHaveTextContent("US$0.25US$0.35");
  });

  it("says that the agent reports no cost, or nothing at all", () => {
    open(s => { s.runUsage = [{ id: "a", ts: 1, input: 1000, cachedInput: 0, output: 100 }]; });
    expect(screen.getByTestId("details-usage")).toHaveTextContent("没有上报这个会话的费用");
  });

  it("says so when the agent reported nothing", () => {
    open(s => { delete s.runUsage; delete s.contextUsedTokens; });
    expect(screen.getByTestId("details-usage-none")).toHaveTextContent("还没有上报");
  });

  it("lists three threads of the same folder, and the others when asked", () => {
    const threads = new DemoDataSource().threads();
    const own = threads.find(thread => thread.id === "thr_web_push")!;
    const others = Array.from({ length: 9 }, (_, i) => ({ ...own, id: `thr_same_${i}`, title: `同目录 ${i}` }));
    const spy = vi.spyOn(DemoDataSource.prototype, "threads").mockReturnValue([own, ...others]);
    open();
    expect(screen.getAllByTestId(/^workspace-sharer:/)).toHaveLength(3);
    const more = screen.getByTestId("workspace-sharers-more");
    expect(more).toHaveTextContent("再显示 6 个");
    fireEvent.click(more);
    expect(screen.getAllByTestId(/^workspace-sharer:/)).toHaveLength(9);
    spy.mockRestore();
  });

  it("closes with Escape only while it covers the thread", () => {
    const onClose = open(undefined, false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
