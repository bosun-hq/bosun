// The files that a thread without a project made, opened from its messages.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { App } from "./App.tsx";
import { clearPictures } from "./state/pictures.ts";

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
const THREAD = "thr_web_push";
let source: DemoDataSource;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", undefined);
  URL.createObjectURL = vi.fn(() => "blob:picture");
  URL.revokeObjectURL = vi.fn();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
  source = new DemoDataSource();
  const snap = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(THREAD)!;
  const { projectId: _, ...location } = snap.summary.location;
  snap.summary.location = { ...location, workspaceMode: "scratch", path: "" };
  const md = "[高清图](./output/poster.png) [提示词](output/prompt.txt) [遮住的路径]([scratch]/output/prompt.txt) [没读过](output/other.txt) [外面](../../private.txt) [别处](/etc/hosts) " +
    "[地址里的图](file://[scratch]/output/new%20year.png) [地址里的文字](file://%5Bscratch%5D/output/prompt.txt) " +
    "![画在里面](file://[scratch]/output/inline.png) [越过去](file://[scratch]//etc/hosts) [别的主机](file://host/output/a.png) [爬出去](file://[scratch]/../private.txt) [本机文件](file:///etc/hosts)";
  snap.items.push({ kind: "assistant", id: "itm_links", ts: Date.now(), md, streaming: false });
});
afterEach(() => {
  cleanup();
  source.close();
  clearPictures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open(label: string) {
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`));
  fireEvent.click(screen.getByText(label).closest("button, a")!);
}
const saving = () => {
  const saveFile = vi.fn(async (_name: string, _bytes: Uint8Array) => {});
  Object.assign(source, { saveFile });
  return saveFile;
};

it("a picture opens in the panel and is saved byte for byte", async () => {
  const read = vi.fn(async () => PNG);
  Object.assign(source, { readProjectImage: read });
  const saveFile = saving();
  const listFiles = vi.spyOn(source, "listFiles");
  open("高清图");
  await screen.findByTestId("file-preview-open-lightbox");
  expect(read).toHaveBeenCalledWith(THREAD, "output/poster.png");
  fireEvent.click(screen.getByTestId("file-preview-download"));
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith("poster.png", PNG));
  // Only what a message names is shown.
  expect(listFiles).not.toHaveBeenCalled();
});

it("a text opens, is copied whole and is saved", async () => {
  const text = "一只猫\nsecond line\n";
  const read = vi.spyOn(source, "readFile").mockResolvedValue({ text, truncated: false });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const saveFile = saving();
  open("提示词");
  await screen.findByText("second line");
  expect(read).toHaveBeenCalledWith(THREAD, "output/prompt.txt");
  fireEvent.click(screen.getByTestId("file-preview-copy"));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
  fireEvent.click(screen.getByTestId("file-preview-download"));
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith("prompt.txt", new TextEncoder().encode(text)));
});

it("a path that the machine shortened opens as well", async () => {
  const read = vi.spyOn(source, "readFile").mockResolvedValue({ text: "x", truncated: false });
  open("遮住的路径");
  await waitFor(() => expect(read).toHaveBeenCalledWith(THREAD, "output/prompt.txt"));
});

it("the address of a file in the folder of the thread opens it", async () => {
  const picture = vi.fn(async () => PNG);
  Object.assign(source, { readProjectImage: picture });
  open("地址里的图");
  await screen.findByTestId("file-preview-open-lightbox");
  expect(picture).toHaveBeenCalledWith(THREAD, "output/new year.png");
  const read = vi.spyOn(source, "readFile").mockResolvedValue({ text: "x", truncated: false });
  fireEvent.click(screen.getByText("地址里的文字").closest("button")!);
  await waitFor(() => expect(read).toHaveBeenCalledWith(THREAD, "output/prompt.txt"));
});

it("a picture that a message holds by its address is shown in it", async () => {
  const read = vi.fn(async (_thread: string, _path: string) => PNG);
  Object.assign(source, { readProjectImage: read });
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`));
  await waitFor(() => expect(read).toHaveBeenCalledWith(THREAD, "output/inline.png"));
});

it("a path outside the folder of the thread is plain text", () => {
  open("提示词");
  for (const label of ["外面", "别处", "别的主机", "爬出去", "越过去", "本机文件"]) expect(screen.getByText(label).closest("button, a[href], [role=button]")).toBeNull();
});

it.each([
  ["not_found", "文件不存在"], ["denied", "没有权限"], ["target_offline", "离线，上线后可查看"],
])("a file that cannot be read says why: %s", async (code, words) => {
  vi.spyOn(source, "readFile").mockRejectedValue(new ProtocolError(code, code));
  open("没读过");
  const shown = await screen.findByTestId("file-preview-error");
  expect(shown.textContent).toContain(words);
});
