import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DemoDataSource, type TimelineItem, type ThreadSnapshot, type ThreadSummary } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { jumpIn } from "./state/jump.ts";
import { PreferencesProvider } from "./state/preferences.tsx";
import { ROWS_AT_FIRST, ROWS_MORE } from "./timeline/row-window.ts";

const drawn = vi.hoisted(() => ({ messages: 0 }));
vi.mock("./components/Messages.tsx", async load => {
  const real = await load<typeof import("./components/Messages.tsx")>();
  return { ...real, AssistantMessage: (props: React.ComponentProps<typeof real.AssistantMessage>) => { drawn.messages++; return <real.AssistantMessage {...props} />; } };
});

const TURNS = 150;
let source: DemoDataSource;
let thread: ThreadSummary;
let shown: ThreadSnapshot;
let tell: () => void;

const question = (i: number): TimelineItem => ({ kind: "user", id: `q${i}`, md: `问题 ${i} 号`, ts: i });
const answer = (i: number): TimelineItem => ({ kind: "assistant", id: `a${i}`, md: `回答 ${i} 号`, streaming: false, ts: i });
const turns = () => Array.from({ length: TURNS }, (_, i) => [question(i), answer(i)]).flat();

beforeEach(() => {
  drawn.messages = 0;
  source = new DemoDataSource();
  thread = source.threads().find(t => !t.archived && !t.parentThreadId)!;
  const snapshot = source.thread(thread.id)!;
  shown = { ...snapshot, queued: [], items: turns(), summary: { ...snapshot.summary, running: false, waiting: [], unread: 0 } };
  vi.spyOn(source, "thread").mockImplementation(() => shown);
  const subscribe = source.subscribe.bind(source);
  const listeners: (() => void)[] = [];
  vi.spyOn(source, "subscribe").mockImplementation(listener => {
    listeners.push(() => listener({ type: "thread", threadId: thread.id }));
    return subscribe(listener);
  });
  tell = () => listeners.forEach(listener => listener());
});
afterEach(() => { cleanup(); source.close(); vi.restoreAllMocks(); localStorage.clear(); });

const ui = (props: Partial<React.ComponentProps<typeof ThreadScreen>> = {}) => (
  <PreferencesProvider>
    <ThreadScreen source={source} threadId={thread.id} desktop showBackButton={false} onBack={() => {}} onOpenMachineSettings={() => {}}
      onOpenThread={() => {}} onOpenArtifact={() => {}} {...props} />
  </PreferencesProvider>
);
const rows = () => document.querySelectorAll(".timeline > [data-row]").length;
/** Gives the conversation a height: 600 on the screen, and 50 for each row. */
function layOut() {
  const body = document.querySelector<HTMLElement>(".scroll-body")!;
  const all = () => [...body.querySelectorAll<HTMLElement>(".timeline > [data-row]")];
  let top = all().length * 50 - 600;
  Object.defineProperties(body, {
    clientHeight: { get: () => 600 }, scrollHeight: { get: () => all().length * 50 },
    scrollTop: { get: () => top, set: (to: number) => { top = to; } },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const index = all().indexOf(this);
    return new DOMRect(0, index < 0 ? 0 : index * 50 - top, 800, index < 0 ? 600 : 50);
  });
  fireEvent.scroll(body);
  return { body, all };
}
const item = (id: string) => document.getElementById(`timeline-item-${id}`);

it("does not draw the messages again while the person types", () => {
  const { rerender } = render(ui({ draft: "", onDraftChange: () => {} }));
  const before = drawn.messages;
  expect(before).toBeGreaterThan(0);
  for (const draft of ["你", "你好", "你好吗"]) rerender(ui({ draft, onDraftChange: () => {} }));
  expect(screen.getByTestId("composer-input")).toHaveValue("你好吗");
  expect(drawn.messages).toBe(before);
});

it("draws a message that a live source changed in place", () => {
  const { rerender } = render(ui());
  const last = shown.items.at(-1) as Extract<TimelineItem, { kind: "assistant" }>;
  last.md = "换了一个回答";
  tell();
  rerender(ui());
  expect(item(last.id)).toHaveTextContent("换了一个回答");
});

it("opens with the newest messages, and brings in the older ones", () => {
  render(ui());
  expect(rows()).toBe(ROWS_AT_FIRST);
  expect(item(`a${TURNS - 1}`)).not.toBeNull();
  expect(item("q0")).toBeNull();
  fireEvent.click(screen.getByTestId("earlier-rows"));
  expect(rows()).toBe(ROWS_AT_FIRST + ROWS_MORE);
  while (screen.queryByTestId("earlier-rows")) fireEvent.click(screen.getByTestId("earlier-rows"));
  expect(rows()).toBe(TURNS * 2);
  expect(item("q0")).not.toBeNull();
});

it("brings in older messages before the reader reaches the top, and keeps the place", () => {
  render(ui());
  const { body, all } = layOut();
  // The reader leaves the end.
  body.scrollTop = 1_500;
  fireEvent.scroll(body);
  body.scrollTop = 850;
  const reading = all()[17]!;
  const at = reading.getBoundingClientRect().top;
  fireEvent.scroll(body);
  expect(rows()).toBe(ROWS_AT_FIRST + ROWS_MORE);
  expect(reading.getBoundingClientRect().top).toBe(at);
});

it("jumps to a message that is not on the page yet", () => {
  const scrolled = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrolled;
  render(ui());
  layOut();
  expect(item("q3")).toBeNull();
  act(() => { jumpIn(thread.id, "q3"); });
  expect(item("q3")).toHaveClass("bosun-jumped-to");
  expect(scrolled.mock.contexts.at(-1)).toBe(item("q3"));
});

it("opens at an old message that a link points to", () => {
  const { rerender } = render(ui());
  layOut();
  rerender(ui({ focusItemId: "a5" }));
  expect(item("a5")).toHaveClass("bosun-jumped-to");
});

it("lets the oldest messages go again once the reader is back at the newest", () => {
  render(ui());
  const { body } = layOut();
  while (screen.queryByTestId("earlier-rows")) fireEvent.click(screen.getByTestId("earlier-rows"));
  expect(rows()).toBe(TURNS * 2);
  body.scrollTop = body.scrollHeight - 600;
  fireEvent.scroll(body);
  expect(rows()).toBe(ROWS_AT_FIRST);
});

it("finds a message that is not on the page", () => {
  render(ui({ findOpen: true }));
  fireEvent.change(screen.getByTestId("thread-find"), { target: { value: "问题 2 号" } });
  expect(item("q2")).not.toBeNull();
  expect(rows()).toBe(1);
});

it("always shows a request that waits for the person", () => {
  const items = turns();
  const demo = new DemoDataSource();
  const request = demo.threads().flatMap(t => demo.thread(t.id)?.items ?? []).find(i => i.kind === "approval" && i.state === "pending")!;
  demo.close();
  items.splice(4, 0, { ...request, id: "ask" });
  shown = { ...shown, items };
  render(ui());
  expect(item("ask")).not.toBeNull();
});
