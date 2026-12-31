import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, loadDrafts, MemoryLocalStore, type StoredDraft, type ThreadSnapshot } from "@bosun/client-core";
import { App } from "./App.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import { browserDraftStore, clearDrafts, keepDrafts, openDrafts, sendKept } from "./state/drafts.ts";

const threadId = "thr_kv_cache";
let source: DemoDataSource;
let snapshot: ThreadSnapshot;
const width = window.innerWidth;

beforeEach(() => {
  source = new DemoDataSource();
  snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(threadId)!;
  snapshot.summary.running = false;
  window.innerWidth = 1440;
});
afterEach(() => {
  cleanup();
  clearDrafts();
  source.close();
  window.innerWidth = width;
});

const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const openThread = async () => {
  fireEvent.click((await screen.findAllByTestId(`thread-row:${threadId}`))[0]!);
  await waitFor(() => expect(screen.getByTestId("composer-card")).toBeInTheDocument());
};
/** The page goes away and comes back. */
const reload = () => {
  act(() => void window.dispatchEvent(new Event("pagehide")));
  cleanup();
  render(<App initialSource={source} />);
};

describe("a draft in the app", () => {
  it("is there again after a reload, and gone once the message was sent", async () => {
    render(<App initialSource={source} />);
    await openThread();
    type("写到一半");
    reload();
    await openThread();
    await waitFor(() => expect(input()).toHaveValue("写到一半"));

    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(snapshot.items.some(item => item.kind === "user" && item.md === "写到一半")).toBe(true));
    reload();
    await openThread();
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
    expect(input()).toHaveValue("");
    expect(screen.queryByTestId("composer-draft-recovery")).toBeNull();
  });

  it("comes back when sending failed, also after a reload", async () => {
    vi.spyOn(source, "sendMessage").mockRejectedValue(new Error("连接已断开"));
    render(<App initialSource={source} />);
    await openThread();
    type("没发出去");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(input()).toHaveValue("没发出去"));
    reload();
    await openThread();
    await waitFor(() => expect(input()).toHaveValue("没发出去"));
    expect(screen.queryByTestId("composer-draft-recovery")).toBeNull();
  });

  it("keeps a message whose result nobody knows, until the conversation has it", async () => {
    vi.spyOn(source, "sendMessage").mockReturnValue(new Promise(() => {}));
    render(<App initialSource={source} />);
    await openThread();
    type("到了没有");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(input()).toHaveValue(""));
    cleanup();
    // A new run of the app does not know what the last one was sending.
    vi.resetModules();
    const { App: NextApp } = await import("./App.tsx");
    const next = render(<NextApp initialSource={source} />);
    await openThread();
    const strip = await screen.findByTestId("composer-draft-recovery");
    expect(strip).toHaveTextContent("发送结果未知。再次发送前，请先核对对话。");
    expect(input()).toHaveValue("");
    fireEvent.click(within(strip).getByRole("button", { name: "删除副本" }));
    await waitFor(() => expect(screen.queryByTestId("composer-draft-recovery")).toBeNull());
    next.unmount();
    expect(window.sessionStorage.getItem("bosun.web.drafts.v1")).toBeNull();
  });

  it("goes over to another pane when its own closes", async () => {
    render(<App initialSource={source} />);
    await openThread();
    type("留给另一栏");
    fireEvent.click(screen.getByTestId("topbar-split-session-btn"));
    fireEvent.click((await screen.findAllByRole("button", { name: "关闭分屏窗格" }))[0]!);
    await openThread();
    expect(input()).toHaveValue("留给另一栏");
  });
});

describe("quotes", () => {
  it("go before the text, survive a reload and can be sent alone", async () => {
    const send = vi.spyOn(source, "sendMessage").mockResolvedValue(undefined);
    snapshot.items.push({ kind: "user", id: "itm_q", md: "第一行\n第二行", ts: Date.now() });
    render(<App initialSource={source} />);
    await openThread();
    const quote = () => screen.getAllByRole("button", { name: "引用到输入框" }).at(-1)!;
    fireEvent.click(quote());
    fireEvent.click(quote());
    expect(screen.getAllByTestId("quote:msg:itm_q")).toHaveLength(1);
    fireEvent.click(within(screen.getByTestId("composer-chips")).getByRole("button", { name: /第一行 ?快照/ }));
    expect(screen.getByTestId("quote-snapshot")).toHaveTextContent("第一行 第二行");

    reload();
    await openThread();
    await screen.findByTestId("quote:msg:itm_q");
    type("改这里");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenLastCalledWith(threadId, "> 第一行\n> 第二行\n\n改这里", [], undefined, expect.any(Function)));
    expect(screen.queryByTestId("composer-chips")).toBeNull();

    fireEvent.click(quote());
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenLastCalledWith(threadId, "> 第一行\n> 第二行", [], undefined, expect.any(Function)));
  });
});

describe("drafts on this device", () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  let store: MemoryLocalStore;
  beforeEach(() => {
    store = new MemoryLocalStore();
  });
  const textsOf = async (account: string) => (await loadDrafts(store, account)).map(d => d.text);

  it("belong to their account, and signing out erases them", async () => {
    let close = openDrafts("acc_a", store, entries => entries);
    await settle();
    keepDrafts({ new: { text: "甲的" } });
    close();
    const seen: StoredDraft[] = [];
    close = openDrafts("acc_b", store, entries => (seen.push(...entries), entries));
    // What the screen still shows of the other account is not taken over.
    keepDrafts({ new: { text: "甲的" } });
    keepDrafts({});
    await settle();
    close();
    await settle();
    expect(seen).toEqual([]);
    expect(await textsOf("acc_a")).toEqual(["甲的"]);
    expect(await textsOf("acc_b")).toEqual([]);

    openDrafts("acc_a", store, entries => entries);
    await settle();
    clearDrafts();
    keepDrafts({ new: { text: "太晚了" } });
    await settle();
    expect(await textsOf("acc_a")).toEqual([]);
  });

  it("come along when the person signs in, once and only for new conversations", async () => {
    const unsigned = browserDraftStore(window.localStorage);
    let close = openDrafts("", unsigned, entries => entries);
    await settle();
    keepDrafts({ new: { text: "登录前写的" }, "pane_1::t": { threadId: "t", text: "本机会话里的" } });
    close();
    await store.updateSetting("acc_a", "drafts.v0", () => [{ id: "new", text: "账号里已有的", at: 1 }]);

    const seen: StoredDraft[] = [];
    close = openDrafts("acc_a", store, entries => (seen.push(...entries), entries), unsigned);
    keepDrafts({});
    await waitFor(() => expect(seen.map(d => d.text)).toEqual(["账号里已有的", "登录前写的"]));
    expect(seen[1]!.id).toMatch(/^new#/);
    close();
    expect((await loadDrafts(unsigned, "")).map(d => d.text)).toEqual(["本机会话里的"]);

    // The next account does not get them.
    const other: StoredDraft[] = [];
    close = openDrafts("acc_b", store, entries => (other.push(...entries), entries), unsigned);
    await settle();
    close();
    expect(other).toEqual([]);
    window.localStorage.removeItem("bosun.web.drafts.v1");
  });

  it("only remove what this page had", async () => {
    const close = openDrafts("acc_a", store, entries => entries);
    await settle();
    keepDrafts({ "pane_1::t": { threadId: "t", text: "一" } });
    window.dispatchEvent(new Event("pagehide"));
    await store.updateSetting("acc_a", "drafts.v0", prev => [...(prev as StoredDraft[]), { id: "new", text: "另一页", at: 1 }]);
    keepDrafts({});
    close();
    await settle();
    expect(await textsOf("acc_a")).toEqual(["另一页"]);
  });

  it("have the message while it is being sent, and not afterwards", async () => {
    openDrafts("acc_a", store, entries => entries);
    await settle();
    let done!: () => void;
    const sent = sendKept("t", "在路上", ["a.png"], () => new Promise<void>(resolve => (done = resolve)));
    await settle();
    expect(await loadDrafts(store, "acc_a")).toMatchObject([{ threadId: "t", text: "在路上", files: ["a.png"], sent: true }]);
    done();
    await sent;
    await settle();
    expect(await textsOf("acc_a")).toEqual([]);
  });
});
