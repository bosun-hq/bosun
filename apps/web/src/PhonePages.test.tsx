import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { App } from "./App.tsx";

const threadId = "thr_web_push";
let source: DemoDataSource;

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 390, writable: true, configurable: true });
  source = new DemoDataSource();
  const snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(threadId)!;
  snapshot.items.push({ kind: "assistant", id: "itm_said", ts: Date.now(), md: "说明在 [README](README.md)。" } as unknown as ThreadSnapshot["items"][number]);
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${threadId}`));
});
afterEach(() => {
  cleanup();
  source.close();
  vi.restoreAllMocks();
});

const back = () => fireEvent.click(screen.getByRole("button", { name: "返回" }));

describe("files and changes on a phone", () => {
  it("opens a file that a message names, over the thread", async () => {
    fireEvent.click(screen.getByRole("button", { name: "README" }));
    const page = within(await screen.findByTestId("phone-page:files"));
    expect(await page.findByRole("heading", { name: "Bosun" })).toBeInTheDocument();
    fireEvent.click(page.getByRole("button", { name: "关闭预览" }));
    expect(await page.findByTestId("file-node:package.json")).toBeInTheDocument();
    back();
    expect(screen.queryByTestId("phone-page:files")).toBeNull();
  });

  it("lists the files and the changes from the thread's sheet, and goes back page by page", async () => {
    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-files-btn"));
    expect(await screen.findByTestId("file-node:README.md")).toBeInTheDocument();
    back();

    fireEvent.click(screen.getByTestId("thread-more-btn"));
    fireEvent.click(screen.getByTestId("thread-diff-btn"));
    const page = within(await screen.findByTestId("phone-page:diff"));
    fireEvent.click(page.getAllByRole("button", { name: /^查看文件/ })[0]!);
    expect(await screen.findByTestId("phone-page:files")).toBeInTheDocument();
    back();
    expect(screen.getByTestId("phone-page:diff")).toBeInTheDocument();
    back();
    expect(screen.queryByTestId("phone-page:diff")).toBeNull();
  });
});
