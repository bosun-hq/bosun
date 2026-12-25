import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, MemoryDeviceKeyStore, MemoryLocalStore, loadDiffNotes, readPullRequest, type DiffLine, type DiffNote, type ThreadSnapshot, type WebLocalStore } from "@bosun/client-core";
import { App } from "./App.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { RightPanel } from "./components/RightPanel.tsx";
import { CLOSED_PANEL, openTab } from "./state/right-panel.ts";
import { clearDiffNotes, diffNotesOf, moveDiffNotes, openDiffNotes, removeDiffNote, saveDiffNote, sendWithDiffNotes } from "./state/diff-notes.ts";
import { PreferencesProvider } from "./state/preferences.tsx";

const restored = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@bosun/client-core", async importOriginal => {
  const core = await importOriginal<typeof import("@bosun/client-core")>();
  return {
    ...core,
    restoreValidatedWebSession: (...args: Parameters<typeof core.restoreValidatedWebSession>) =>
      restored.session ? Promise.resolve(restored.session) : core.restoreValidatedWebSession(...args),
  };
});

/** The one of Node does not take the events of jsdom. */
class TestChannel {
  static all = new Set<TestChannel>();
  onmessage: (() => void) | null = null;
  constructor(readonly name: string) {
    TestChannel.all.add(this);
  }
  postMessage() {
    for (const other of TestChannel.all) if (other !== this && other.name === this.name) setTimeout(() => other.onmessage?.(), 0);
  }
  close() {
    TestChannel.all.delete(this);
  }
}

const lines: DiffLine[] = [
  { type: "hunk", text: "@@ -10,2 +10,3 @@" },
  { type: "context", oldLine: 10, newLine: 10, text: "keep" },
  { type: "del", oldLine: 11, text: "old" },
  { type: "add", newLine: 11, text: "new" },
  { type: "add", newLine: 12, text: "more" },
  { type: "hunk", text: "@@ -40 +41 @@" },
  { type: "context", oldLine: 40, newLine: 41, text: "far" },
];
const threadId = "thr_kv_cache";
let source: DemoDataSource;
let snapshot: ThreadSnapshot;

beforeEach(() => {
  source = new DemoDataSource();
  // What the source itself holds, not the copy it hands out.
  snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(threadId)!;
  snapshot.summary.running = false;
  snapshot.items.push({
    kind: "tool_run",
    id: "itm_edit",
    ts: Date.now(),
    summary: "编辑 src/a.ts",
    steps: [{ id: "s1", title: "编辑 src/a.ts", status: "ok", duration: "", diff: { path: "src/a.ts", kind: "update", added: 2, removed: 1, lines } }],
  } as ThreadSnapshot["items"][number]);
});
afterEach(() => {
  cleanup();
  clearDiffNotes();
  source.close();
});

const Screen = () => (
  <PreferencesProvider>
    <ThreadScreen source={source} threadId={threadId} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
  </PreferencesProvider>
);
const openDiff = () => {
  fireEvent.click(screen.getByTestId("file-row:s1"));
  return screen.getByTestId("diff:src/a.ts");
};
const line = (diff: HTMLElement, index: number) => diff.querySelector(`[data-note-line="${index}"]`)!;
const write = (text: string) => fireEvent.change(screen.getByTestId("diff-note-input"), { target: { value: text } });

it("collects notes on lines and sends them with the next message", async () => {
  const send = vi.spyOn(source, "sendMessage").mockRejectedValueOnce(new Error("断开了")).mockResolvedValue();
  render(<Screen />);
  const diff = openDiff();
  fireEvent.click(line(diff, 1));
  expect(screen.queryByTestId("diff-notes")).not.toBeInTheDocument();
  // While nothing is written, another line makes it a range. It ends where the file part ends.
  fireEvent.click(line(diff, 3));
  write("合成一行");
  fireEvent.click(line(diff, 6));
  write("这里也改");
  fireEvent.click(screen.getByText("完成"));
  expect(screen.getAllByTestId("diff-note").map(n => n.textContent)).toEqual(["合成一行", "这里也改"]);
  expect(screen.getByTestId("diff-notes")).toHaveTextContent("2 条批注");

  fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "请修改" } });
  fireEvent.click(screen.getByTestId("send-btn"));
  await screen.findByText(/断开了/);
  expect(diffNotesOf(threadId)).toHaveLength(2);
  fireEvent.click(screen.getByTestId("send-btn"));
  await waitFor(() => expect(screen.queryByTestId("diff-notes")).not.toBeInTheDocument());
  expect(send.mock.lastCall![1]).toBe(
    "请修改\n\n批注 `src/a.ts` 第 10–11 行\n\n```diff\n keep\n-old\n+new\n```\n\n合成一行\n\n" +
      "批注 `src/a.ts` 第 41 行\n\n```diff\n far\n```\n\n这里也改",
  );
  expect(screen.queryByTestId("diff-note")).not.toBeInTheDocument();
});

it.each([["queue", "queueMessage"], ["steer", "steer"]] as const)("sends notes alone to a running thread (%s)", async (duringRun, method) => {
  window.localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ duringRun }));
  snapshot.summary.running = true;
  const send = vi.spyOn(source, method).mockResolvedValue();
  render(<Screen />);
  fireEvent.click(line(openDiff(), 4));
  write("删掉");
  fireEvent.click(screen.getByTestId("diff-notes-send"));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![1]).toContain("第 12 行");
  expect(diffNotesOf(threadId)).toEqual([]);
  window.localStorage.removeItem("bosun.web.ui-prefs.v1");
});

it("selects a range by dragging over the line numbers", () => {
  render(<Screen />);
  const diff = openDiff();
  fireEvent.mouseDown(line(diff, 4).querySelector(".diff-gutter")!, { button: 0 });
  fireEvent.mouseEnter(line(diff, 2));
  fireEvent.mouseUp(window);
  write("一起看");
  expect(diffNotesOf(threadId)[0]).toMatchObject({ at: 2, lines: lines.slice(2, 5) });
});

it("shows, edits and removes the same notes in the review pane and above the composer", () => {
  const { unmount } = render(<Screen />);
  fireEvent.click(line(openDiff(), 3));
  write("第一版");
  unmount();
  expect(window.sessionStorage.getItem("bosun.web.diff-notes.v1")).toContain("第一版");

  render(
    <>
      <Screen />
      <RightPanel layout={openTab(CLOSED_PANEL, { kind: "diff", threadId: snapshot.summary.id })} snapshot={{ ...snapshot, fileDiffs: [{ path: "src/a.ts", kind: "update", added: 2, removed: 1, lines }] }} subtasks={[]} onChange={vi.fn()} />
    </>,
  );
  const inPane = within(screen.getByTestId("desktop-split-pane"));
  expect(inPane.getByTestId("diff-note")).toHaveTextContent("第一版");
  fireEvent.click(screen.getByText("1 条批注"));
  fireEvent.click(within(screen.getByTestId("diff-notes-item")).getByText("第一版"));
  fireEvent.change(screen.getByTestId("diff-notes-input"), { target: { value: "" } });
  fireEvent.change(screen.getByTestId("diff-notes-input"), { target: { value: "第二版" } });
  expect(inPane.getByTestId("diff-note")).toHaveTextContent("第二版");
  fireEvent.click(inPane.getByLabelText("移除批注"));
  expect(screen.queryByTestId("diff-notes")).not.toBeInTheDocument();
});

it("carries notes over to the thread that goes on", () => {
  render(<Screen />);
  fireEvent.click(line(openDiff(), 3));
  write("别丢");
  act(() => moveDiffNotes(new Map([[threadId, "thr_next"]])));
  expect(diffNotesOf(threadId)).toEqual([]);
  expect(diffNotesOf("thr_next")).toHaveLength(1);
});

it("asks the agent to fix failed checks, and says when it was asked", async () => {
  const pr = (headSha: string) =>
    readPullRequest({ snapshot: { url: "https://github.com/acme/app/pull/7", state: "OPEN", headSha, checks: [{ name: "lint", state: "FAILURE" }] } })!;
  snapshot.summary.pullRequest = pr("a".repeat(40));
  render(<Screen />);
  const row = () => screen.getByTestId("thread-pr-fix:checks");
  expect(row()).toHaveTextContent("未通过：lint");
  fireEvent.click(within(row()).getByText("让 Agent 修复"));
  await waitFor(() => expect(row()).toHaveTextContent("已发给 Agent再发一次"));

  // Another device only has the conversation.
  cleanup();
  render(<Screen />);
  expect(row()).toHaveTextContent("已发给 Agent再发一次");
  cleanup();
  snapshot.summary.pullRequest = pr("b".repeat(40));
  render(<Screen />);
  expect(row()).toHaveTextContent("让 Agent 修复");
  expect(row()).not.toHaveTextContent("已发给");
});

describe("notes on this device", () => {
  const me = "acc_me";
  const noteOf = (id: string, text = id): DiffNote => ({ id, path: "src/a.ts", at: 3, lines: lines.slice(3, 4), text });
  const textsOf = (id = threadId) => diffNotesOf(id).map(n => n.text);
  const stored = async (store: WebLocalStore) => (await loadDiffNotes(store, me)).map(({ note }) => note.text);
  let store: MemoryLocalStore;
  let close: () => void;
  const open = (account = me, at: WebLocalStore = store) => {
    close = openDiffNotes(account, at);
  };
  /** A closed tab leaves nothing but the store. */
  const reload = async (account = me, at: WebLocalStore = store) => {
    close();
    window.sessionStorage.clear();
    expect(textsOf()).toEqual([]);
    open(account, at);
    await new Promise(resolve => setTimeout(resolve, 0));
  };

  beforeEach(() => {
    vi.stubGlobal("BroadcastChannel", TestChannel);
    store = new MemoryLocalStore();
    open();
  });
  afterEach(() => {
    close();
    restored.session = null;
    vi.unstubAllGlobals();
  });

  it("shows them on their lines after the tab closed, also one that is still being typed", async () => {
    const { unmount } = render(<Screen />);
    fireEvent.click(line(openDiff(), 3));
    write("写到一半");
    unmount();
    expect(window.sessionStorage.getItem("bosun.web.diff-notes.v1")).toBeNull();
    expect(JSON.stringify(window.localStorage)).not.toContain("写到一半");

    await reload();
    render(<Screen />);
    openDiff();
    expect(screen.getByTestId("diff-note")).toHaveTextContent("写到一半");
    expect(screen.getByTestId("diff-notes")).toHaveTextContent("1 条批注");
  });

  it("keeps a note above the composer when the diff no longer has its line", async () => {
    saveDiffNote(threadId, { ...noteOf("a"), lines: [{ type: "add", newLine: 99, text: "gone" }] });
    await reload();
    render(<Screen />);
    openDiff();
    expect(screen.queryByTestId("diff-note")).not.toBeInTheDocument();
    expect(screen.getByTestId("diff-notes")).toHaveTextContent("1 条批注");
  });

  it("erases them when they are deleted or sent, but not before the message is through", async () => {
    saveDiffNote(threadId, noteOf("a"));
    saveDiffNote(threadId, noteOf("b"));
    removeDiffNote(threadId, "a");
    await expect(sendWithDiffNotes(threadId, "", () => Promise.reject(new Error("断开了")))).rejects.toThrow("断开了");
    expect(textsOf()).toEqual(["b"]);

    let sent = () => {};
    const sending = sendWithDiffNotes(threadId, "", () => new Promise(resolve => (sent = resolve)));
    expect(textsOf()).toEqual([]);
    expect(await stored(store)).toEqual(["b"]);
    sent();
    await sending;
    await reload();
    expect(textsOf()).toEqual([]);
    expect(await stored(store)).toEqual([]);
  });

  it("does not show them to another account", async () => {
    saveDiffNote(threadId, noteOf("a"));
    await reload("acc_other");
    expect(textsOf()).toEqual([]);
    await reload();
    expect(textsOf()).toEqual(["a"]);

    // Without a store of its own, the tab keeps them for one account only.
    close();
    close = openDiffNotes(me);
    saveDiffNote(threadId, noteOf("b"));
    close();
    close = openDiffNotes("acc_other");
    expect(textsOf()).toEqual([]);
    expect(window.sessionStorage.getItem("bosun.web.diff-notes.v1")).toBeNull();
  });

  it("does not bring notes back when a message fails after signing out", async () => {
    saveDiffNote(threadId, noteOf("a"));
    let fail = (_: Error) => {};
    const sending = sendWithDiffNotes(threadId, "", () => new Promise((_, reject) => (fail = reject)));
    clearDiffNotes();
    fail(new Error("断开了"));
    await expect(sending).rejects.toThrow();
    expect(textsOf()).toEqual([]);
    expect(await stored(store)).toEqual([]);
  });

  it("keeps the notes of two tabs, and each tab hears of the other", async () => {
    vi.resetModules();
    const other = await import("./state/diff-notes.ts");
    const closeOther = other.openDiffNotes(me, store);
    saveDiffNote(threadId, noteOf("a"));
    other.saveDiffNote(threadId, noteOf("b"));
    expect(await stored(store)).toEqual(["a", "b"]);
    await waitFor(() => expect(textsOf()).toEqual(["a", "b"]));
    await waitFor(() => expect(other.diffNotesOf(threadId)).toHaveLength(2));

    await other.sendWithDiffNotes(threadId, "", async () => {});
    await waitFor(() => expect(textsOf()).toEqual([]));
    closeOther();
  });

  it("erases them when the person signs out, also in the other tab", async () => {
    vi.stubGlobal("innerWidth", 1280);
    close();
    const account = source.accountId;
    restored.session = { ok: true, session: source, dataStore: store };
    const authServices = {
      authStore: new MemoryLocalStore(),
      keyStore: new MemoryDeviceKeyStore(),
      fetchImpl: async () => new Response("{}"),
    };
    const first = render(<App authServices={authServices} />);
    await screen.findByTestId("sidebar-settings-btn");
    act(() => saveDiffNote(threadId, noteOf("a")));
    first.unmount();
    expect(textsOf()).toEqual([]);

    render(<App authServices={authServices} />);
    await screen.findByTestId("sidebar-settings-btn");
    await waitFor(() => expect(textsOf()).toEqual(["a"]));
    vi.resetModules();
    const other = await import("./state/diff-notes.ts");
    const closeOther = other.openDiffNotes(account, store);
    await waitFor(() => expect(other.diffNotesOf(threadId)).toHaveLength(1));

    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-nav:account"));
    fireEvent.click(screen.getByTestId("switch-signin-btn"));
    expect(textsOf()).toEqual([]);
    expect(await loadDiffNotes(store, account)).toEqual([]);
    await waitFor(() => expect(other.diffNotesOf(threadId)).toEqual([]));
    await screen.findByText("已退出登录。");
    closeOther();
  });

  it("keeps them when the desktop app quits, and shows them only while the account is signed in", async () => {
    vi.stubGlobal("innerWidth", 1280);
    close();
    let kept: unknown = null;
    /** One run of the desktop app. The port, and so the browser storage, is new each time. */
    const run = (port: number, accountSettings: boolean) => {
      const signedIn = { kind: "signed_in", account_id: me, device_id: "dev_me", email: "me@example.test" };
      const stateOf = (authState: unknown) => ({
        state: {
          connectionState: { kind: "disconnected" }, authState, machines: [], projects: [], threads: [], attention: [], subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
        },
        devices: [], threadDetails: {},
      });
      let events: ReadableStreamDefaultController<Uint8Array>;
      const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/state")) return Response.json(stateOf(signedIn));
        if (String(url).endsWith("/events")) return new Response(new ReadableStream<Uint8Array>({ start: controller => void (events = controller) }));
        const action = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (action.kind === "accountSetting") return Response.json({ ok: true, outcome: { value: kept } });
        if (action.kind === "replaceAccountSetting") {
          expect(action.previous).toEqual(kept);
          kept = action.value;
          return Response.json({ ok: true, outcome: { replaced: true } });
        }
        return Response.json({ ok: true, outcome: {} });
      };
      window.sessionStorage.clear();
      window.__BOSUN_DESKTOP_BRIDGE__ = { baseUrl: `http://127.0.0.1:${port}`, token: "t", client: "bosun-desktop", accountSettings };
      const { unmount } = render(<App authServices={{ fetchImpl }} />);
      const signedOut = { look: 1, full: true, ...stateOf({ kind: "signed_out" }), stateGone: [], threadsGone: [], artifactPreviews: {} };
      const signOutElsewhere = () =>
        events.enqueue(new TextEncoder().encode(`event: state\ndata: ${JSON.stringify(signedOut)}\n\n`));
      return { quit: unmount, signOutElsewhere };
    };
    try {
      const first = run(41001, true);
      await screen.findByTestId("bosun-app-shell");
      act(() => saveDiffNote(threadId, noteOf("a")));
      await waitFor(() => expect(JSON.stringify(kept)).toContain('"a"'));
      expect(window.sessionStorage.getItem("bosun.web.diff-notes.v1")).toBeNull();
      first.quit();

      const second = run(41002, true);
      await screen.findByTestId("bosun-app-shell");
      await waitFor(() => expect(textsOf()).toEqual(["a"]));
      act(() => second.signOutElsewhere());
      await waitFor(() => expect(textsOf()).toEqual([]));
      second.quit();

      // An older app cannot keep them, so they stay in the tab as before.
      const older = run(41003, false);
      await screen.findByTestId("bosun-app-shell");
      act(() => saveDiffNote(threadId, noteOf("b")));
      expect(window.sessionStorage.getItem("bosun.web.diff-notes.v1")).toContain('"b"');
      older.quit();
    } finally {
      delete window.__BOSUN_DESKTOP_BRIDGE__;
    }
  });
});

it("sends the notes on a subtask to its main thread when the person wants that", async () => {
  const parent = source.threads().find(t => t.id !== threadId && !t.parentThreadId)!;
  snapshot.summary.parentThreadId = parent.id;
  source.thread(parent.id)!.summary.running = false;
  (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(parent.id)!.summary.running = false;
  const send = vi.spyOn(source, "sendMessage").mockRejectedValueOnce(new Error("断开了")).mockResolvedValue();
  render(<Screen />);
  fireEvent.click(line(openDiff(), 1));
  write("留着这一行");
  expect(screen.getByTestId("diff-notes")).toHaveTextContent("随下一条消息发送");
  fireEvent.click(screen.getByTestId("diff-notes-recipient"));
  fireEvent.click(screen.getByText("发给主线程"));
  expect(screen.getByTestId("diff-notes")).toHaveTextContent("不随这里的消息发送");

  // A message to the subtask leaves them where they are.
  fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "继续" } });
  await act(async () => fireEvent.click(screen.getByTestId("send-btn")));
  expect(send.mock.calls[0]!.slice(0, 2)).toEqual([threadId, "继续"]);
  expect(diffNotesOf(threadId)).toHaveLength(1);

  await act(async () => fireEvent.click(screen.getByTestId("diff-notes-send")));
  const [to, text] = send.mock.calls.at(-1)!;
  expect(to).toBe(parent.id);
  expect(text).toContain(`关于子任务“${snapshot.summary.title}”的改动`);
  expect(text).toContain("留着这一行");
  expect(await screen.findByTestId("diff-notes-sent")).toHaveTextContent("1 条批注已发给主线程");
  expect(diffNotesOf(threadId)).toHaveLength(0);
});

it("starts with the recipient from the settings, and asks nobody in a thread of its own", () => {
  localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ chat: { subtaskReplies: "parent" } }));
  saveDiffNote(threadId, { id: "n1", path: "src/a.ts", at: 1, lines: [lines[1]!], text: "留着" });
  const { rerender } = render(<Screen />);
  expect(screen.queryByTestId("diff-notes-recipient")).toBeNull();
  expect(screen.getByTestId("diff-notes")).toHaveTextContent("随下一条消息发送");
  snapshot.summary.parentThreadId = source.threads().find(t => t.id !== threadId && !t.parentThreadId)!.id;
  rerender(<Screen />);
  expect(screen.getByTestId("diff-notes-recipient")).toHaveTextContent("发给主线程");
  localStorage.removeItem("bosun.web.ui-prefs.v1");
});
