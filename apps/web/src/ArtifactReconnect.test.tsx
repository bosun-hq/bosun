import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DemoDataSource, type ArtifactItem, type ConnectionState } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { App } from "./App.tsx";

const THREAD = "thr_web_push";
const ARTIFACT = "itm_art_1";
const MARKDOWN = "# 断线重连说明\n\n| 步骤 | 结果 |\n| --- | --- |\n| 恢复 | 已补载 |";

interface Request { version: number; finish: (content?: string) => void; fail: (code: string, message?: string) => void }

/** The demo account with one artifact that has no content yet, and a relay connection that the test switches. */
function setup(width: number, kind: "markdown" | "html" | "text" = "markdown") {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
  const source = new DemoDataSource();
  const inner = source as unknown as { emit: (event: unknown) => void };
  const item = source.thread(THREAD)!.items.find((i): i is ArtifactItem => i.kind === "artifact" && i.id === ARTIFACT)!;
  Object.assign(item, { artifactKind: kind, previewHtml: undefined, previewText: undefined, title: `preview.${kind}` });
  let state: ConnectionState = "connected";
  source.connection = () => state;
  const requests: Request[] = [];
  /** Answers by the connection at once. Turned off, the test answers each request itself. */
  const auto = { on: true };
  const load = vi.fn((_thread: string, _artifact: string) => new Promise<void>((resolve, reject) => {
    const version = item.version;
    const request: Request = {
      version,
      finish: (content = MARKDOWN) => {
        if (item.version === version) {
          if (kind === "html") item.previewHtml = content; else item.previewText = content;
          inner.emit({ type: "thread", threadId: THREAD });
        }
        resolve();
      },
      fail: (code, message = "未连接中继，恢复连接后可加载产物") => reject(new ProtocolError(code, message)),
    };
    requests.push(request);
    if (auto.on) { if (state === "connected") request.finish(); else request.fail("disconnected"); }
  }));
  (source as unknown as { loadArtifactPreview: unknown }).loadArtifactPreview = load;
  const announce = () => {
    inner.emit({ type: "connection", state });
    inner.emit({ type: "machines" });
    inner.emit({ type: "threads" });
  };
  const connect = async (next: ConnectionState) => act(async () => { state = next; announce(); });
  const settle = (then: () => void) => act(async () => then());
  const bump = () => act(async () => {
    item.version += 1;
    delete item.previewHtml;
    delete item.previewText;
    inner.emit({ type: "thread", threadId: THREAD });
  });
  const view = render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`));
  const open = () => act(async () => { fireEvent.click(screen.getByTestId(`artifact-card:${ARTIFACT}`)); });
  return { source, item, load, requests, auto, connect, announce: () => act(async () => announce()), settle, bump, open, view };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const failed = () => screen.queryByTestId("artifact-preview-error");

describe.each([1440, 390])("an artifact opened without a connection, %i px wide", width => {
  it("loads once by itself when the connection is back", async () => {
    const app = setup(width);
    await app.connect("offline");
    await app.open();
    expect(failed()).toHaveTextContent("未连接中继");
    expect(failed()).toHaveTextContent("自动加载");
    expect(app.load).toHaveBeenCalledTimes(1);

    await app.connect("reconnecting");
    expect(app.load).toHaveBeenCalledTimes(1);
    await app.connect("connected");
    expect(screen.getByRole("heading", { name: "断线重连说明" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "已补载" })).toBeInTheDocument();
    expect(failed()).toBeNull();
    await app.announce();
    await app.announce();
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it.each(["html", "text"] as const)("does the same for %s", async kind => {
    const app = setup(width, kind);
    await app.connect("offline");
    await app.open();
    expect(failed()).not.toBeNull();
    await app.connect("connected");
    expect(failed()).toBeNull();
    expect(app.item.previewHtml ?? app.item.previewText).toBe(MARKDOWN);
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it.each(["integrity", "not_found", "unauthorized", "too_large", "unsupported", "unavailable"])("leaves %s to the person", async code => {
    const app = setup(width);
    app.auto.on = false;
    await app.open();
    await app.settle(() => app.requests[0]!.fail(code, "这次没有成功"));
    for (let i = 0; i < 3; i++) {
      await app.connect("offline");
      await app.connect("connected");
    }
    expect(app.load).toHaveBeenCalledTimes(1);
    expect(failed()).toHaveTextContent("这次没有成功");
    expect(failed()).not.toHaveTextContent("自动加载");
    await act(async () => { fireEvent.click(screen.getByTestId("artifact-preview-retry")); });
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it("loads again when the connection was back before the request failed", async () => {
    const app = setup(width);
    app.auto.on = false;
    await app.open();
    await app.connect("offline");
    await app.connect("connected");
    expect(app.load).toHaveBeenCalledTimes(1);
    await app.settle(() => app.requests[0]!.fail("disconnected"));
    expect(app.load).toHaveBeenCalledTimes(2);
    await app.settle(() => app.requests[1]!.finish());
    expect(screen.getByRole("heading", { name: "断线重连说明" })).toBeInTheDocument();
  });

  it("asks once for each recovery, however often it is announced and fails", async () => {
    const app = setup(width);
    app.auto.on = false;
    await app.connect("offline");
    await app.open();
    await app.settle(() => app.requests[0]!.fail("disconnected"));
    for (let round = 1; round <= 3; round++) {
      await app.connect("connected");
      await app.announce();
      expect(app.load).toHaveBeenCalledTimes(1 + round);
      await app.settle(() => app.requests[round]!.fail("disconnected"));
      await app.announce();
      await app.announce();
      expect(app.load).toHaveBeenCalledTimes(1 + round);
      expect(screen.getByTestId("artifact-preview-retry")).toBeInTheDocument();
      await app.connect("offline");
    }
  });

  it("joins a manual retry with the recovery", async () => {
    const app = setup(width);
    app.auto.on = false;
    await app.connect("offline");
    await app.open();
    await app.settle(() => app.requests[0]!.fail("disconnected"));
    const retry = screen.getByTestId("artifact-preview-retry");
    await act(async () => { fireEvent.click(retry); fireEvent.click(retry); });
    await app.connect("connected");
    expect(app.load).toHaveBeenCalledTimes(2);
    await app.settle(() => app.requests[1]!.finish());
    expect(failed()).toBeNull();
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it("does nothing for a closed preview, and a late answer does not open it", async () => {
    const app = setup(width);
    app.auto.on = false;
    await app.open();
    await act(async () => { fireEvent.click(screen.getByTestId(width === 390 ? "artifact-mobile-back" : "artifact-pane-close")); });
    await app.connect("offline");
    await app.settle(() => app.requests[0]!.fail("disconnected"));
    await app.connect("connected");
    expect(app.load).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(width === 390 ? "mobile-artifact-pane" : "desktop-artifact-pane")).toBeNull();

    await app.open();
    expect(app.load).toHaveBeenCalledTimes(2);
    await app.settle(() => app.requests[1]!.finish());
    expect(screen.getByRole("heading", { name: "断线重连说明" })).toBeInTheDocument();
  });

  it("does not show the failure of an old version on the new one", async () => {
    const app = setup(width);
    app.auto.on = false;
    await app.open();
    const first = app.item.version;
    await app.bump();
    expect(app.requests.map(r => r.version)).toEqual([first, first + 1]);
    await app.settle(() => app.requests[0]!.fail("integrity", "旧版本校验失败"));
    expect(screen.queryByText("旧版本校验失败")).toBeNull();
    expect(screen.getByTestId("artifact-preview-loading")).toBeInTheDocument();
    await app.settle(() => app.requests[1]!.finish("# 第二版"));
    expect(screen.getByRole("heading", { name: "第二版" })).toBeInTheDocument();
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it("does not load a deleted artifact when the connection is back", async () => {
    const app = setup(width);
    await app.connect("offline");
    await app.open();
    await app.settle(() => { app.item.state = "deleted"; });
    await app.connect("connected");
    expect(screen.getByTestId("artifact-preview-deleted")).toBeInTheDocument();
    expect(app.load).toHaveBeenCalledTimes(1);
  });

});

it("drops an old answer after the person went to another thread", async () => {
  const app = setup(1440);
  app.auto.on = false;
  await app.open();
  const other = app.source.threads().find(t => t.id !== THREAD && !t.parentThreadId && screen.queryByTestId(`thread-row:${t.id}`))!;
  await act(async () => { fireEvent.click(screen.getByTestId(`thread-row:${other.id}`)); });
  await app.connect("offline");
  await app.settle(() => app.requests[0]!.fail("disconnected"));
  await app.connect("connected");
  expect(app.load).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("desktop-artifact-pane")).toBeNull();

  await act(async () => { fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`)); });
  expect(app.load).toHaveBeenCalledTimes(2);
  await app.settle(() => app.requests[1]!.finish());
  expect(screen.getByRole("heading", { name: "断线重连说明" })).toBeInTheDocument();
});

it("does not take an answer for the account before into the next one", async () => {
  const before = setup(1440);
  before.auto.on = false;
  await before.open();
  const next = new DemoDataSource();
  Object.assign(next, { accountId: "acc_other", deviceId: "dev_other" });
  await act(async () => { before.view.rerender(<App initialSource={next} />); });
  await before.settle(() => before.requests[0]!.fail("integrity", "上个账号的错误"));
  await before.connect("connected");
  expect(screen.queryByText("上个账号的错误")).toBeNull();
  expect(before.load).toHaveBeenCalledTimes(1);
});

describe("a preview behind another tab", () => {
  it("waits until it is looked at, and then loads once", async () => {
    const app = setup(1440);
    await app.connect("offline");
    await app.open();
    expect(app.load).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByTestId("split-pane-add")); });
    expect(screen.queryByTestId("desktop-artifact-pane")).toBeNull();
    await app.connect("connected");
    expect(app.load).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: /preview/ })); });
    expect(screen.getByRole("heading", { name: "断线重连说明" })).toBeInTheDocument();
    expect(app.load).toHaveBeenCalledTimes(2);
  });
});
