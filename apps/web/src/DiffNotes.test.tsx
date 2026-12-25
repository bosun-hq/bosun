import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, readPullRequest, type DiffLine, type ThreadSnapshot } from "@bosun/client-core";
import { ThreadScreen } from "./screens/ThreadScreen.tsx";
import { DesktopSplitPane } from "./components/DesktopChrome.tsx";
import { clearDiffNotes, diffNotesOf, moveDiffNotes } from "./state/diff-notes.ts";
import { PreferencesProvider } from "./state/preferences.tsx";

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
  fireEvent.click(within(screen.getByTestId("tool-run:itm_edit")).getAllByRole("button")[0]!);
  fireEvent.click(within(screen.getByTestId("tool-step:s1")).getAllByRole("button")[0]!);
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
      <DesktopSplitPane snapshot={{ ...snapshot, fileDiffs: [{ path: "src/a.ts", kind: "update", added: 2, removed: 1, lines }] }} subtasks={[]} onClose={vi.fn()} />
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
