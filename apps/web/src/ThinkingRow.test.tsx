import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DemoDataSource, type TimelineItem } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(cleanup);

const user = { id: "u", kind: "user", md: "你是什么模型", ts: 1 };
const thought = (id: string, streaming = false, text = "") =>
  ({ id, kind: "reasoning", summary: "", text, durationMs: streaming ? 0 : 7_000, ...(streaming ? { streaming } : {}), ts: Date.now() });
const says = (id: string, md: string, streaming = false) => ({ id, kind: "assistant", md, streaming, ts: 3 });
const command = (id: string, status: "running" | "ok") =>
  ({ id, kind: "tool_run", summary: "", ts: 4, steps: [{ id: `${id}_s`, kind: "shell", status, title: "ls", code: "ls", duration: "" }] });

/** Draws a thread with these items and gives its text and how many lines say that the agent thinks. */
function draw(items: object[], { running = true, desktop = true } = {}) {
  cleanup();
  const source = new DemoDataSource();
  const threadId = source.threads()[0]!.id;
  const snapshot = structuredClone(source.thread(threadId)!);
  Object.assign(snapshot.summary, { running, waiting: [] });
  delete snapshot.summary.starting;
  snapshot.items = [user, ...items] as TimelineItem[];
  vi.spyOn(source, "thread").mockImplementation(() => snapshot);
  const { container } = render(
    <PreferencesProvider>
      <ThreadScreen source={source} threadId={threadId} desktop={desktop} showBackButton={false} onBack={vi.fn()} onOpenMachineSettings={vi.fn()} />
    </PreferencesProvider>,
  );
  const timeline = container.querySelector(".timeline")!;
  return { timeline, thinks: timeline.textContent!.match(/思考中/g)?.length ?? 0 };
}

it.each([true, false])("has one line for a thought and what follows it (desktop: %s)", desktop => {
  // Between a thought that ended and what comes next, the same line goes on.
  const { timeline, thinks } = draw([thought("r1")], { desktop });
  expect(thinks).toBe(1);
  expect(timeline).not.toHaveTextContent("已思考");
  expect(screen.queryByTestId("thread-running-indicator")).toBeNull();
  // The answer has no word yet.
  expect(draw([thought("r1"), says("a", "", true)], { desktop }).thinks).toBe(1);
  expect(draw([thought("r1")], { desktop, running: false }).timeline).toHaveTextContent("已思考 7 秒");
});

it("tells thinking after a message from the first thought", () => {
  const { timeline } = draw([thought("r1"), says("a", "我查一下。")]);
  expect(timeline).toHaveTextContent("已思考 7 秒");
  expect(screen.getByTestId("thread-running-indicator")).toHaveTextContent("继续思考中");
  // The runtime says the same a moment later, with the same words.
  const next = draw([thought("r1"), says("a", "我查一下。"), thought("r2", true)]);
  expect(next.timeline).toHaveTextContent("继续思考中");
  expect(next.thinks).toBe(1);
  expect(draw([]).timeline).not.toHaveTextContent("继续");
});

it.each([true, false])("shows a command while it runs, and thinking after it in the same line (desktop: %s)", desktop => {
  const before = [thought("r1"), says("a", "我查一下。"), command("c1", "ok")];
  const running = draw([...before, command("c2", "running")], { desktop });
  expect(running.thinks).toBe(0);
  expect(running.timeline).toHaveTextContent(desktop ? "正在运行 2 条命令" : /工作记录 · 2 步.*ls/);
  const after = draw([...before, command("c2", "ok")], { desktop });
  expect(after.thinks).toBe(1);
  expect(after.timeline).toHaveTextContent(desktop ? /已运行 2 条命令.*继续思考中/ : /2 步.*继续思考中/);
  expect(after.timeline.querySelectorAll("[data-row='work']")).toHaveLength(running.timeline.querySelectorAll("[data-row='work']").length);
  // An answer after them means that they are over.
  expect(draw([...before, command("c2", "ok"), says("b", "好了", true)], { desktop }).timeline).not.toHaveTextContent("正在运行");
});

it("keeps no room for a footer under a message that work follows", () => {
  const footers = (items: object[], running = true) => draw(items, { running }).timeline.querySelectorAll(".msg--assistant .msg-footer").length;
  expect(footers([says("a", "我查一下。")])).toBe(0);
  expect(footers([says("a", "我查一下。"), command("c1", "running")])).toBe(0);
  // Text that arrives keeps its place, so the footer moves nothing when it comes.
  expect(footers([says("a", "我查", true)])).toBe(1);
  expect(footers([says("a", "我查一下。")], false)).toBe(1);
});
