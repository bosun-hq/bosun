import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, readWorkspaceDiff, type ThreadSnapshot, type WorkspaceChange, type WorkspaceChanges } from "@bosun/client-core";
import { RightPanel } from "./components/RightPanel.tsx";
import { CLOSED_PANEL, openTab } from "./state/right-panel.ts";

let source: DemoDataSource;
let snapshot: ThreadSnapshot;
const list = vi.fn<() => Promise<WorkspaceChanges>>();
const diff = vi.fn(async (_thread: string, file: WorkspaceChange) =>
  readWorkspaceDiff({ diff: "--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1,1 @@\n+from the shell\n", truncated: false }, file));

const setup = (machine: { supportsWorkspaceChanges?: boolean; online?: boolean }) => {
  source = new DemoDataSource();
  const { fileDiffs: _, changedFiles: __, ...rest } = source.thread("thr_kv_cache")!;
  snapshot = { ...rest, items: [], summary: { ...rest.summary, running: true } };
  vi.spyOn(source, "machines").mockReturnValue(source.machines().map(m => ({ ...m, online: true, ...machine })));
  Object.assign(source, { workspaceChanges: list, workspaceDiff: diff });
};
const pane = (running = true) => (
  <RightPanel layout={openTab(CLOSED_PANEL, { kind: "diff", threadId: snapshot.summary.id })} source={source} snapshot={{ ...snapshot, summary: { ...snapshot.summary, running } }} subtasks={[]} onChange={vi.fn()} />
);

beforeEach(() => {
  list.mockReset().mockResolvedValue({ git: true, files: [{ path: "out.txt", kind: "add" }], truncated: false });
  diff.mockClear();
});
afterEach(cleanup);

it("shows files that a command wrote, says whose they may be, and reads a diff only when asked", async () => {
  setup({ supportsWorkspaceChanges: true });
  const { rerender } = render(pane());
  const file = await screen.findByTestId("workspace-change:out.txt");
  expect(screen.getByText("本线程还没有用编辑工具改过文件。")).toBeInTheDocument();
  expect(screen.getByText(/不一定是本线程改的/)).toBeInTheDocument();
  expect(diff).not.toHaveBeenCalled();
  fireEvent.click(file);
  expect(await screen.findByText(/from the shell/)).toBeInTheDocument();

  // A new state of the same run asks nothing. The end of the run does.
  rerender(pane());
  expect(list).toHaveBeenCalledTimes(1);
  rerender(pane(false));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByLabelText("重新读取改动")).toBeEnabled());
  fireEvent.click(screen.getByLabelText("重新读取改动"));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
});

it("says why nothing can be shown", async () => {
  setup({ supportsWorkspaceChanges: true });
  list.mockResolvedValue({ git: false, files: [], truncated: false });
  render(pane());
  expect(await screen.findByText(/没有使用 Git/)).toBeInTheDocument();
  cleanup();

  list.mockRejectedValue(new Error("机器没有回应"));
  render(pane());
  expect(await screen.findByRole("alert")).toHaveTextContent("机器没有回应");
  cleanup();

  list.mockClear();
  setup({});
  render(pane());
  expect(screen.getByText(/需要更新/)).toBeInTheDocument();
  cleanup();
  setup({ supportsWorkspaceChanges: true, online: false });
  render(pane());
  expect(screen.getByText(/连上这台机器后/)).toBeInTheDocument();
  expect(list).not.toHaveBeenCalled();
});
