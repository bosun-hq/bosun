import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { App } from "./App.tsx";

let source: DemoDataSource;
afterEach(() => {
  cleanup();
  source.close();
  vi.restoreAllMocks();
});

function show(scratch: boolean) {
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
  source = new DemoDataSource();
  const thread = "thr_web_push";
  const snap = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(thread)!;
  if (scratch) {
    const location = { ...snap.summary.location, workspaceMode: "scratch" as const, path: "/fixture/temp" };
    Reflect.deleteProperty(location, "projectId");
    snap.summary.location = location;
  }
  const md = "[下载高清宣传图](./output/imagegen/poster.png) · [生成提示词](./output/imagegen/prompt.txt) · [站点](https://example.org/) · [外部文件](../../private.txt)";
  snap.items.push({kind:"assistant", id:"itm_fixture", ts:Date.now(), md} as unknown as ThreadSnapshot["items"][number]);
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId("thread-row:" + thread));
}

for (const scratch of [false,true]) {
  const mode = scratch ? "scratch" : "project";
  it(mode + " keeps ordinary https links and limits access to the workspace", () => {
    show(scratch);
    expect(screen.getByText("站点").closest("a")?.getAttribute("href")).toBe("https://example.org/");
    expect(screen.getByText("外部文件").closest("button,a[href],[role=button]")).toBeNull();
  });
  for (const label of ["下载高清宣传图","生成提示词"]) {
    it(mode + " exposes a working file action for " + label, () => {
      show(scratch);
      const item = screen.getByText(label);
      console.info(mode, label, item.tagName, item.className);
      expect(item.closest("button:not(:disabled),a[href],[role=button]:not([aria-disabled=true])")).not.toBeNull();
    });
  }
}
