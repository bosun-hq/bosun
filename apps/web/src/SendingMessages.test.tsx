import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type BosunDataSource, DemoDataSource, type ThreadId, type ThreadSnapshot } from "@bosun/client-core";
import { NewThreadScreen } from "./screens/NewThreadScreen.tsx";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

const THREAD = "thr_web_push";
let demo: DemoDataSource;
beforeEach(() => {
  demo = new DemoDataSource();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  demo.close();
});

/** What the source itself holds, not the copy it hands out. */
const stored = () => (demo as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(THREAD)!;

function Screen({ threadId = THREAD }: { threadId?: ThreadId }) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => demo.subscribe(redraw), []);
  return (
    <PreferencesProvider>
      <ThreadScreen source={demo} threadId={threadId} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>
  );
}
const composer = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const submit = (text: string) => {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.click(screen.getByTestId("send-btn"));
};

/** Sends that wait until the test lets them through. */
function held(method: "sendMessage" | "createThread") {
  let settle!: { resolve: (value: never) => void; reject: (err: Error) => void };
  vi.spyOn(demo, method).mockImplementation(() => new Promise<never>((resolve, reject) => (settle = { resolve, reject })) as never);
  return { resolve: (value?: unknown) => settle.resolve(value as never), reject: (err: Error) => settle.reject(err) };
}
const redraw = () => demo.setThreadPinned(THREAD, true);

it("shows a message at once, and exactly once when the thread has it", async () => {
  stored().summary.running = false;
  stored().queued = [];
  const send = held("sendMessage");
  render(<Screen />);
  submit("先看测试");
  expect(await screen.findByTestId("sending-message")).toHaveTextContent(/^先看测试$/);
  expect(composer().value).toBe("");
  expect(screen.queryByTestId("thread-running-indicator")).not.toBeInTheDocument();
  // The service keeps it. The machine has not answered yet.
  const [, , , , onStored] = vi.mocked<BosunDataSource["sendMessage"]>(demo.sendMessage).mock.calls[0]!;
  act(() => onStored!());
  expect(screen.getByTestId("sending-message")).toHaveTextContent("先看测试已发送");
  // This line stands under the message until the agent shows something.
  const line = screen.getByTestId("thread-running-indicator");
  expect(line).toHaveTextContent(/^思考中$/);
  expect(screen.getByTestId("sending-message").compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

  await act(async () => {
    stored().items.push({ kind: "user", id: "itm_new", md: "先看测试", ts: Date.now() });
    await redraw();
  });
  expect(screen.queryByTestId("sending-message")).not.toBeInTheDocument();
  expect(screen.getAllByText("先看测试")).toHaveLength(1);
  expect(screen.getByTestId("thread-running-indicator")).toBe(line);
  await act(async () => send.resolve());
  expect(screen.getAllByText("先看测试")).toHaveLength(1);

  await act(async () => {
    Object.assign(stored().summary, { running: true, starting: true, waiting: [] });
    await redraw();
  });
  expect(screen.getByTestId("thread-running-indicator")).toBe(line);
  expect(line).toHaveTextContent("思考中");
  // Only a start that takes long says what it waits for.
  await waitFor(() => expect(line).toHaveTextContent(/正在启动 \S+/), { timeout: 5000 });
});

it("gives the text back when sending fails, before what was written meanwhile", async () => {
  stored().summary.running = false;
  const send = held("sendMessage");
  render(<Screen />);
  submit("第一条");
  fireEvent.change(composer(), { target: { value: "第二条" } });
  await act(async () => send.reject(new Error("断开了")));
  expect(screen.queryByTestId("sending-message")).not.toBeInTheDocument();
  expect(composer().value).toBe("第一条\n\n第二条");
  expect(screen.getByText(/断开了/)).toBeInTheDocument();
});

it("shows the first message while the thread is created, and until the thread has it", async () => {
  const create = held("createThread");
  const onCreated = vi.fn();
  const { unmount } = render(
    <PreferencesProvider>
      <NewThreadScreen source={demo} desktop onBack={vi.fn()} onCreated={onCreated} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>,
  );
  submit("修登录");
  expect(await screen.findByTestId("sending-message")).toHaveTextContent("修登录");
  expect(screen.getByTestId("thread-running-indicator")).toHaveTextContent("正在创建会话");
  // The line says it. A second note under the message would say the same.
  expect(screen.queryByText("正在发送…")).not.toBeInTheDocument();
  await act(async () => create.reject(new Error("断开了")));
  expect(screen.queryByTestId("sending-message")).not.toBeInTheDocument();
  expect(composer().value).toBe("修登录");

  fireEvent.click(screen.getByTestId("send-btn"));
  await screen.findByTestId("sending-message");
  await act(async () => create.resolve(THREAD));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith(THREAD));
  unmount();
  Object.assign(stored(), { items: [], queued: [] });
  render(<Screen />);
  expect(screen.getByTestId("sending-message")).toHaveTextContent("修登录已送达");
  await act(async () => {
    stored().items.push({ kind: "user", id: "itm_first", md: "修登录", ts: Date.now() });
    await redraw();
  });
  expect(screen.queryByTestId("sending-message")).not.toBeInTheDocument();
});

it("says that a message is being sent only when that takes long", async () => {
  stored().summary.running = false;
  held("sendMessage");
  render(<Screen />);
  submit("慢一点");
  expect(await screen.findByTestId("sending-message")).toHaveTextContent(/^慢一点$/);
  await waitFor(() => expect(screen.getByTestId("sending-message")).toHaveTextContent("慢一点正在发送…"), { timeout: 3000 });
});

it("shows thinking while it is written and hides one without text", () => {
  Object.assign(stored().summary, { running: true, waiting: [], unread: 0 });
  stored().items = [
    { kind: "user", id: "u", md: "go", ts: Date.now() },
    { kind: "reasoning", id: "empty", summary: "空的思考", text: "", durationMs: 0, ts: 1 },
    { kind: "reasoning", id: "r", summary: "思考过程", text: "先读代码", durationMs: 0, ts: 1, streaming: true },
  ];
  render(<Screen />);
  expect(screen.getByText(/先读代码/)).toBeInTheDocument();
  expect(screen.queryByText("空的思考")).not.toBeInTheDocument();
});
