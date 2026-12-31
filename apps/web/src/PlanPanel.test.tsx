import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, settleFollowUps, type QuestionItem, type TimelineItem } from "@bosun/client-core";
import { App } from "./App.tsx";

const KV = "thr_kv_cache";
const pick = (label: string) => ({ label });
const ask = (id: string, prompt: string, over: Partial<QuestionItem> = {}): QuestionItem => ({
  kind: "question", id, recordId: id, machine: "gpu-box-01", runtime: "Codex", state: "waiting", followUp: true, linked: true, ts: Date.now() - 60_000,
  questions: [{ id: "q", header: "", prompt, options: [pick("蓝"), pick("绿")], multiSelect: false, allowOther: true }], ...over,
});

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

/** The app at a thread, with these items after the ones of the demo. */
function show(items: TimelineItem[] = [], { thread = KV, width = 1440, keep = true } = {}) {
  setViewport(width);
  const source = new DemoDataSource();
  const there = source["threadsMap"].get(thread)!.items as TimelineItem[];
  if (!keep) there.length = 0;
  there.push(...items);
  settleFollowUps(there, []);
  const view = render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${thread}`));
  return { source, view };
}
const pane = () => screen.getByTestId("desktop-split-pane");
const count = () => screen.getByTestId("needs-you-count").textContent;

it("counts everything that waits under the header, whatever its kind, and lists each in the panel", () => {
  show([ask("f1", "用哪种颜色？")]);
  expect(count()).toBe("需要你 · 3");
  fireEvent.click(screen.getByTestId("needs-you-count"));
  expect(pane()).toHaveAttribute("data-view", "plan");
  expect(within(pane()).getByTestId("plan-matter:itm_kv_plan1")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("question-line:f1"));
  const row = within(pane()).getByTestId("plan-matter:f1");
  expect(row).toHaveAttribute("data-highlight");
  expect(within(row).getByTestId("question-option:f1:1")).toBeInTheDocument();
  // It folds without an answer, and still waits.
  fireEvent.click(screen.getByTestId("plan-matter-toggle:f1"));
  expect(within(row).queryByTestId("question-option:f1:1")).toBeNull();
  expect(count()).toBe("需要你 · 3");
  // The line in the conversation opens it again.
  fireEvent.click(screen.getByTestId("question-line:f1"));
  expect(within(row).getByTestId("question-option:f1:1")).toBeInTheDocument();
});

it("shows approvals in the panel, where they are answered as in the conversation", async () => {
  const { source } = show([], { thread: "thr_web_push" });
  const open = source.thread("thr_web_push")!.items.find(item => item.kind === "approval" && item.state === "pending")!;
  fireEvent.click(screen.getByTestId(`needs-you:${open.id}`));
  fireEvent.click(within(pane()).getByTestId(`approve-once:${open.id}`));
  await waitFor(() => expect(source.thread("thr_web_push")!.items.find(item => item.id === open.id)).toMatchObject({ state: "approved" }));
  expect(screen.queryByTestId(`needs-you:${open.id}`)).toBeNull();
});

it("answers one of several questions, closes no other, and shows it once as a whole message", async () => {
  const { source } = show([ask("f1", "用哪种颜色？"), ask("f2", "用哪种字体？")], { keep: false });
  expect(count()).toBe("需要你 · 2");
  await act(() => source.sendMessage(KV, "顺便看下日志"));
  expect(count()).toBe("需要你 · 2");
  fireEvent.click(screen.getByTestId("question-line:f2"));
  fireEvent.click(within(pane()).getByTestId("question-option:f2:2"));
  await waitFor(() => expect(count()).toBe("需要你 · 1"));
  expect(screen.getByTestId("needs-you:f1")).toBeInTheDocument();
  const chat = within(screen.getByTestId("desktop-workspace-card"));
  const answers = chat.getAllByText("用哪种字体？").filter(el => el.closest(".user-bubble"));
  expect(answers).toHaveLength(1);
  expect(answers[0]!.closest(".user-bubble")).toHaveTextContent("提问：用哪种字体？回答：绿");
  // What the agent gets is the answer alone.
  expect(source.thread(KV)!.items.findLast(item => item.kind === "user")).toMatchObject({ md: "绿", answers: { question: "f2" } });
});

it("copies a question together with its answer", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { followUp: _, linked: __, ...waited } = ask("b", "用哪种颜色？", { state: "answered", answer: { q: { selected: ["蓝"], other: "深一点" } }, resolvedAt: Date.now() });
  show([waited], { keep: false });
  const message = screen.getByTestId("question-answered:b");
  expect(message).toHaveTextContent("提问：用哪种颜色？回答：蓝，深一点");
  expect(screen.queryByTestId("question-card:b")).toBeNull();
  fireEvent.click(within(message).getByRole("button", { name: /复制/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("提问：用哪种颜色？\n回答：蓝，深一点"));
});

it("opens by itself once, and keeps what was typed while the panel is closed", () => {
  const { view, source } = show([ask("f1", "用哪种颜色？")], { keep: false });
  expect(pane()).toHaveAttribute("data-view", "plan");
  fireEvent.change(within(pane()).getByTestId("question-own:f1"), { target: { value: "深蓝" } });
  fireEvent.click(screen.getByTestId("split-pane-tab-close:plan"));
  expect(screen.queryByTestId("desktop-split-pane")).toBeNull();
  expect(count()).toBe("需要你 · 1");
  view.unmount();
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${KV}`));
  expect(screen.queryByTestId("desktop-split-pane")).toBeNull();
  fireEvent.click(screen.getByTestId("needs-you:f1"));
  expect(within(pane()).getByTestId("question-own:f1")).toHaveValue("深蓝");
});

it("keeps the answer when it could not be sent, and sends it once when it is pressed twice", async () => {
  const { source } = show([ask("f1", "用哪种颜色？")], { keep: false });
  const answer = vi.spyOn(source, "answerQuestion").mockRejectedValueOnce(new Error("机器离线"));
  fireEvent.change(within(pane()).getByTestId("question-own:f1"), { target: { value: "深蓝" } });
  fireEvent.click(within(pane()).getByTestId("question-submit:f1"));
  expect(await within(pane()).findByTestId("question-error:f1")).toHaveTextContent("机器离线");
  expect(within(pane()).getByTestId("question-own:f1")).toHaveValue("深蓝");
  const again = within(pane()).getByTestId("question-submit:f1");
  fireEvent.click(again);
  fireEvent.click(again);
  await waitFor(() => expect(screen.queryByTestId("needs-you")).toBeNull());
  expect(answer).toHaveBeenCalledTimes(2);
});

it("opens as a page on a phone and goes back to the question in the conversation", () => {
  show([ask("f1", "用哪种颜色？")], { width: 390, keep: false });
  expect(screen.queryByTestId("phone-page:plan")).toBeNull();
  fireEvent.click(screen.getByTestId("needs-you:f1"));
  const page = screen.getByTestId("phone-page:plan");
  fireEvent.click(within(page).getByTestId("show-in-chat:f1"));
  expect(screen.queryByTestId("phone-page:plan")).toBeNull();
  expect(screen.getByTestId("question-line:f1")).toHaveAttribute("data-highlight");
});

it("shows the plan, the agents with their state, and what is over, folded", () => {
  const { source } = show([{ kind: "step_list", id: "s", ts: 1, active: true, md: "", steps: [{ text: "读代码", state: "done" }, { text: "改代码", state: "running" }, { text: "测试", state: "pending" }] }], { thread: "thr_web_push" });
  fireEvent.click(screen.getByTestId("toggle-split"));
  fireEvent.click(screen.getByTestId("launcher:plan"));
  expect(screen.getByTestId("plan-current")).toHaveTextContent("1 / 3");
  const mine = source.subtasks().filter(task => task.parentThreadId === "thr_web_push");
  const [task] = mine;
  expect(mine.length).toBeGreaterThan(0);
  if (screen.queryByTestId("plan-done")) fireEvent.click(within(screen.getByTestId("plan-done")).getAllByRole("button")[0]!);
  for (const { id, title } of mine) expect(screen.getByTestId(`plan-task:${id}`)).toHaveTextContent(title);
  fireEvent.click(within(screen.getByTestId(`plan-task:${task!.id}`)).getByRole("button"));
  expect(screen.getByTestId(`plan-task-open:${task!.id}`)).toBeInTheDocument();
});

it("names the choices of a question that waits, and says what became of one that was ignored", () => {
  show([
    ask("f1", "先备份吗？", { questions: [{ id: "q", header: "", prompt: "先备份吗？", options: [pick("备份 (Recommended)"), pick("不备份")], multiSelect: false, allowOther: true }] }),
    ask("f2", "用哪种字体？", { state: "skipped" }),
  ], { keep: false });
  expect(screen.getByTestId("question-line:f1")).toHaveTextContent("先备份吗？等你回答备份、不备份");
  const ignored = screen.getByTestId("question-line:f2");
  expect(ignored).toHaveTextContent("已忽略");
  expect(ignored.querySelector("svg")).toBeInTheDocument();
});

it("shows pictures that were sent together in one size", () => {
  const file = (id: string, width: number, height: number) => ({ id, name: `${id}.png`, bytes: 9, kind: "image" as const, mime: "image/png", width, height });
  show([
    { kind: "user", id: "u1", md: "看图", ts: 1, attachments: [file("a", 1600, 400), file("b", 300, 900)] },
    { kind: "user", id: "u2", md: "这张", ts: 2, attachments: [file("c", 300, 900)] },
  ], { keep: false });
  const shape = (id: string) => screen.getByTestId(`picture:${id}`).style.cssText;
  expect(shape("a")).toBe(shape("b"));
  expect(shape("c")).not.toBe(shape("a"));
});

it("says so when there is nothing", () => {
  show([], { keep: false, thread: "thr_kv_cache" });
  expect(screen.queryByTestId("needs-you")).toBeNull();
});
