import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type DiffLine, type FileNode, type ThreadSnapshot, type UnifiedFileDiff } from "@bosun/client-core";
import { App } from "./App.tsx";
import { DiffView, firstChangedLine } from "./components/DiffView.tsx";
import { changedWords, diffRuns, splitRows } from "./diff/lines.ts";
import { changedFiles, linkedFile, pathInProject } from "./files/paths.ts";
import { clearFilePreviews } from "./files/useFilePreview.ts";

const threadId = "thr_web_push";
const lines: DiffLine[] = [
  { type: "hunk", text: "@@ -3,3 +3,4 @@" },
  { type: "context", oldLine: 3, newLine: 3, text: "const keep = 1;" },
  { type: "del", oldLine: 4, text: "const size = read(old, 10);" },
  { type: "add", newLine: 4, text: "const size = read(next, 10);" },
  { type: "add", newLine: 5, text: "// more" },
];
const diff: UnifiedFileDiff = { path: "src/a.ts", kind: "update", added: 2, removed: 1, lines };

let source: DemoDataSource;
let snapshot: ThreadSnapshot;
beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
  source = new DemoDataSource();
  // What the source itself holds, not the copy it hands out.
  snapshot = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(threadId)!;
});
afterEach(() => {
  cleanup();
  clearFilePreviews();
  source.close();
  vi.restoreAllMocks();
});

const start = () => {
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${threadId}`));
};
const openView = (key: string) => {
  fireEvent.click(screen.getByTestId("toggle-split"));
  fireEvent.keyDown(document.body, { key });
};
const say = (text: string) => snapshot.items.push({ kind: "assistant", id: "itm_said", ts: Date.now(), md: text } as unknown as ThreadSnapshot["items"][number]);
const step = (extra: object) => snapshot.items.push({
  kind: "tool_run", id: "itm_step", ts: Date.now(), summary: "", steps: [{ id: "s1", title: "", status: "ok", duration: "", ...extra }],
} as unknown as ThreadSnapshot["items"][number]);

describe("paths", () => {
  it("keeps a recorded path inside the project", () => {
    expect(pathInProject("/home/me/app/src/a.ts", "/home/me/app/")).toBe("src/a.ts");
    expect(pathInProject("./src/a.ts", "/home/me/app")).toBe("src/a.ts");
    for (const outside of ["/etc/passwd", "../x", "src/../../x", "/home/me/app2/a.ts", "~/x", "C:\\x", ".git/config", ""]) {
      expect(pathInProject(outside, "/home/me/app")).toBeUndefined();
    }
  });

  it("reads the file and the line of a link", () => {
    expect(linkedFile("src/a.ts#L12-L20", "/p")).toEqual({ path: "src/a.ts", line: 12 });
    expect(linkedFile("/p/src/a.ts:7", "/p")).toEqual({ path: "src/a.ts", line: 7 });
    expect(linkedFile("file:///p/%E6%96%87.md", "/p")).toEqual({ path: "文.md" });
    expect(linkedFile("../README.md", "/p", "docs")).toEqual({ path: "README.md" });
    for (const other of ["../../x.md", "/etc/passwd", "javascript:alert(1)//a.b", "mailto:a@b.c", "#part", "word", "//host/a.b", "a.ts?x=1"]) {
      expect(linkedFile(other, "/p", "docs")).toBeUndefined();
    }
  });

  it("marks what the thread added and changed", () => {
    const edit = (path: string, kind: UnifiedFileDiff["kind"], extra: object = {}, status = "ok") => ({ status, diff: { path, kind, lines: [], ...extra } });
    const marks = changedFiles({
      summary: { location: { path: "/p" } },
      items: [{ kind: "tool_run", steps: [
        edit("/p/new.ts", "add"), edit("new.ts", "update"), edit("old.ts", "update"), edit("gone.ts", "update"), edit("gone.ts", "delete"),
        edit("from.ts", "update", { movedTo: "to.ts" }), edit("failed.ts", "update", {}, "failed"),
      ] }],
    } as unknown as ThreadSnapshot);
    expect([...marks]).toEqual([["new.ts", "A"], ["old.ts", "M"], ["to.ts", "M"]]);
  });
});

describe("the lines of a diff", () => {
  it("are coloured by the file's language, with the changed words marked", () => {
    const runs = diffRuns(diff);
    expect(runs.map(line => line.map(run => run.text).join(""))).toEqual(lines.map(line => line.text));
    expect(runs[1]).toContainEqual({ text: "const", kind: "keyword" });
    expect(runs[4]).toEqual([{ text: "// more", kind: "comment" }]);
    expect(runs[2]!.filter(run => run.changed).map(run => run.text)).toEqual(["old"]);
    expect(runs[3]!.filter(run => run.changed).map(run => run.text)).toEqual(["next"]);
  });

  it("marks no words in lines that have little in common", () => {
    expect(changedWords("return cache.get(key);", "throw new Error(message)")).toBeUndefined();
    expect(changedWords("a b c d", "a x y d")).toEqual({ old: [[2, 5]], new: [[2, 5]] });
  });

  it("stand side by side by their order in the change", () => {
    expect(splitRows(lines)).toEqual([{ old: 0, new: 0 }, { old: 1, new: 1 }, { old: 2, new: 3 }, { new: 4 }]);
    expect(firstChangedLine(diff)).toBe(4);
  });

  it("take notes in both layouts", () => {
    const { container, rerender } = render(<DiffView diff={diff} notesFor={"t" as never} layout="split" />);
    expect(container.querySelectorAll(".diff-row")).toHaveLength(3);
    expect(container.querySelectorAll(".diff-empty")).toHaveLength(1);
    // A line that did not change is there twice, but only one of them is for the keyboard.
    expect(container.querySelectorAll('[data-note-line="1"]')).toHaveLength(1);
    fireEvent.click(container.querySelector('[data-note-line="2"]')!);
    fireEvent.change(screen.getByTestId("diff-note-input"), { target: { value: "为什么" } });
    rerender(<DiffView diff={diff} notesFor={"t" as never} />);
    expect(screen.getByTestId("diff-note-input")).toHaveValue("为什么");
  });
});

describe("文件", () => {
  it("opens folders and shows a file in colour", async () => {
    start();
    openView("f");
    for (const folder of ["apps", "apps/web", "apps/web/src", "apps/web/src/push"]) fireEvent.click(await screen.findByTestId(`file-node:${folder}`));
    fireEvent.click(screen.getByTestId("file-node:apps/web/src/push/register.ts"));
    const preview = await screen.findByTestId("file-preview");
    await waitFor(() => expect(preview.querySelector(".syntax-keyword")).toHaveTextContent("export"));
    expect(screen.getByTestId("file-preview-badge")).toHaveTextContent("当前文件");
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
  });

  it("finds files by name with its shortcut", async () => {
    start();
    openView("f");
    await screen.findByTestId("file-node:docs");
    fireEvent.keyDown(document.body, { key: "F", ctrlKey: true, shiftKey: true });
    const field = screen.getByTestId("file-search");
    fireEvent.change(field, { target: { value: "push.md" } });
    fireEvent.click(screen.getByTestId("file-match:docs/push.md"));
    expect(await screen.findByTestId("file-preview-title")).toHaveTextContent("docs/push.md");
    fireEvent.change(field, { target: { value: "nothing" } });
    expect(screen.getByText("没有匹配的文件")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByTestId("file-node:docs")).toBeInTheDocument();
  });

  it("reads a folder that was cut short when it is opened, and asks again after an error", async () => {
    const big: FileNode = { name: "big", path: "big", kind: "directory", children: [], truncated: true };
    const list = vi.spyOn(source, "listFiles").mockImplementation(async (_, path) => (path ? [{ name: "in.ts", path: "big/in.ts", kind: "file" }] : [big]));
    list.mockResolvedValueOnce([big]).mockRejectedValueOnce(new Error("断开"));
    start();
    openView("f");
    fireEvent.click(await screen.findByTestId("file-node:big"));
    fireEvent.click(await within(screen.getByTestId("files-panel")).findByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("file-node:big/in.ts")).toBeInTheDocument();
  });

  it("says that a binary file cannot be shown, and why a file could not be read", async () => {
    const read = vi.spyOn(source, "readFile").mockResolvedValueOnce({ truncated: false });
    start();
    openView("f");
    fireEvent.click(await screen.findByTestId("file-node:package.json"));
    expect(await screen.findByTestId("file-preview-binary")).toHaveTextContent("此文件类型不支持内嵌预览");
    read.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "expired" }));
    fireEvent.click(screen.getByTestId("file-node:README.md"));
    expect(await screen.findByTestId("file-preview-error")).toHaveTextContent("超时");
    fireEvent.click(screen.getByTestId("file-preview-retry"));
    expect(await screen.findByRole("heading", { name: "Bosun" })).toBeInTheDocument();
  });
});

describe("from a message", () => {
  it("a link to a file opens it at its line, and one to the outside does not", async () => {
    say("看 [注册](apps/web/src/push/register.ts#L2) 和 [密码](/etc/passwd)");
    start();
    expect(screen.queryByRole("button", { name: "密码" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "注册" }));
    expect(await screen.findByTestId("file-line-highlight:2")).toHaveTextContent("subscribe");
    // The same link again, after the file was closed.
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    fireEvent.click(screen.getByRole("button", { name: "注册" }));
    expect(await screen.findByTestId("file-line-highlight:2")).toBeInTheDocument();
  });

  it("a changed file opens in 差异 and in 文件", async () => {
    step({ diff: { ...diff, path: `${snapshot.summary.location.path}/src/a.ts` } });
    start();
    fireEvent.click(screen.getByTestId("file-open:s1"));
    expect(screen.getByTestId("split-pane-tab:diff")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByTestId("file-view:s1"));
    expect(await screen.findByTestId("file-preview-title")).toHaveTextContent("src/a.ts");
  });
});

it("the two layouts of 差异 are remembered", () => {
  start();
  openView("d");
  fireEvent.click(screen.getByRole("radio", { name: "并排" }));
  expect(document.querySelector('[data-layout="split"]')).toBeInTheDocument();
  expect(window.localStorage.getItem("bosun.web.diff-layout.v1")).toBe('"split"');
});
