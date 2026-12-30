// A picture of the project that changes under the same path, opened again from the links of a thread.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DemoDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { App } from "./App.tsx";
import { clearPictures } from "./state/pictures.ts";

const icon = (name: string) => new Uint8Array(readFileSync(resolve(__dirname, "../public/icons", name)));
const BIG = icon("icon-512.png");
const SMALL = icon("icon-192.png");
const THREAD = "thr_web_push";
let source: DemoDataSource;
let urls = 0;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", undefined);
  URL.createObjectURL = vi.fn(() => `blob:picture-${++urls}`);
  URL.revokeObjectURL = vi.fn();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
  source = new DemoDataSource();
  const snap = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(THREAD)!;
  const { projectId: _, ...location } = snap.summary.location;
  snap.summary.location = { ...location, workspaceMode: "scratch", path: "" };
  // The computer of the thread is in reach, so nothing earlier stands in for a read.
  for (const machine of (source as unknown as { machinesList: { online: boolean }[] }).machinesList) machine.online = true;
  snap.items.push({ kind: "assistant", id: "itm_pics", ts: Date.now(), streaming: false, md: "[第一张](out/one.png) [第二张](out/two.png) [再看第一张](out/one.png)" });
});
afterEach(() => {
  cleanup();
  source.close();
  clearPictures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const click = (label: string) => fireEvent.click(screen.getByText(label).closest("button, a")!);
const badge = () => screen.queryByTestId("file-preview-badge")?.textContent;
const title = () => screen.getByTestId("file-preview-title").textContent;
const shownUrl = () => screen.getByTestId("file-preview-open-lightbox").querySelector("img")!.getAttribute("src");
function start(readProjectImage: (thread: string, path: string) => Promise<Uint8Array>) {
  const read = vi.fn(readProjectImage);
  const saveFile = vi.fn(async (_name: string, _bytes: Uint8Array) => {});
  Object.assign(source, { readProjectImage: read, saveFile });
  render(<App initialSource={source} />);
  fireEvent.click(screen.getByTestId(`thread-row:${THREAD}`));
  return { read, saveFile, paths: () => read.mock.calls.map(([, path]) => path) };
}

it("a picture that was replaced under the same path is read again when it is opened again, and its new bytes are saved", async () => {
  const disk: Record<string, Uint8Array> = { "out/one.png": BIG, "out/two.png": SMALL };
  const { saveFile, paths } = start(async (_thread, path) => disk[path]!);
  click("第一张");
  await waitFor(() => expect(badge()).toBe("512×512"));
  const firstUrl = shownUrl();
  disk["out/one.png"] = SMALL;
  click("第二张");
  await waitFor(() => expect(title()).toBe("out/two.png"));
  await waitFor(() => expect(badge()).toBe("192×192"));
  click("再看第一张");
  await waitFor(() => expect(title()).toBe("out/one.png"));
  await waitFor(() => expect(badge()).toBe("192×192"));
  expect(paths()).toEqual(["out/one.png", "out/two.png", "out/one.png"]);
  fireEvent.click(screen.getByTestId("file-preview-download"));
  await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
  const [name, bytes] = saveFile.mock.calls[0]!;
  expect(name).toBe("one.png");
  expect(bytes.byteLength).toBe(SMALL.byteLength);
  expect(bytes).toEqual(SMALL);
  // The first read is let go once the newer one is shown.
  expect(shownUrl()).not.toBe(firstUrl);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(firstUrl);
});

it("while the same path is read again nothing of the earlier version is shown or saved, and a late answer does not win", async () => {
  const pending: { path: string; done: (bytes: Uint8Array) => void }[] = [];
  const { saveFile, paths } = start((_thread, path) => new Promise(done => pending.push({ path, done })));
  click("第一张");
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => pending[0]!.done(BIG));
  await waitFor(() => expect(badge()).toBe("512×512"));

  click("再看第一张");
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(screen.getByTestId("file-preview-loading")).toBeTruthy();
  expect(badge()).toBeUndefined();
  expect(screen.queryByTestId("file-preview-download")).toBeNull();
  expect(screen.queryByTestId("file-preview-open-lightbox")).toBeNull();

  click("第一张");
  await waitFor(() => expect(pending).toHaveLength(3));
  expect(paths()).toEqual(["out/one.png", "out/one.png", "out/one.png"]);
  await act(async () => pending[2]!.done(SMALL));
  await waitFor(() => expect(badge()).toBe("192×192"));
  // The read that was asked for before answers last, with the old bytes.
  await act(async () => pending[1]!.done(BIG));
  expect(badge()).toBe("192×192");
  fireEvent.click(screen.getByTestId("file-preview-download"));
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith("one.png", SMALL));
});

it("a picture that is gone when it is opened again says so, and the old one is not offered", async () => {
  let gone = false;
  start(async (_thread, path) => {
    if (gone && path === "out/one.png") throw new ProtocolError("not_found", "文件不存在");
    return BIG;
  });
  click("第一张");
  await waitFor(() => expect(badge()).toBe("512×512"));
  gone = true;
  click("再看第一张");
  const shown = await screen.findByTestId("file-preview-error");
  expect(shown.textContent).toContain("文件不存在");
  expect(badge()).toBeUndefined();
  expect(screen.queryByTestId("file-preview-download")).toBeNull();
});

it("closing and opening the picture again reads it again", async () => {
  const disk: Record<string, Uint8Array> = { "out/one.png": BIG };
  const { saveFile, paths } = start(async (_thread, path) => disk[path]!);
  click("第一张");
  await waitFor(() => expect(badge()).toBe("512×512"));
  fireEvent.click(screen.getByTestId("file-preview-title").parentElement!.querySelector('[aria-label="关闭预览"]')!);
  await waitFor(() => expect(screen.queryByTestId("file-preview-title")).toBeNull());
  disk["out/one.png"] = SMALL;
  click("第一张");
  await waitFor(() => expect(badge()).toBe("192×192"));
  expect(paths()).toEqual(["out/one.png", "out/one.png"]);
  fireEvent.click(screen.getByTestId("file-preview-download"));
  await waitFor(() => expect(saveFile).toHaveBeenCalledWith("one.png", SMALL));
});

it("a later answer shows the file as it is now, and the earlier one keeps what it showed", async () => {
  const items = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(THREAD)!.items;
  // In a project the pictures of a message are read on their own.
  const { location } = (source as unknown as { threadsMap: Map<string, ThreadSnapshot> }).threadsMap.get(THREAD)!.summary;
  Object.assign(location, { workspaceMode: "main", path: "/work", projectId: source.machines()[0]!.projects[0]!.id });
  items.push({ kind: "assistant", id: "itm_draft", ts: Date.now(), streaming: false, md: "![初稿](out/poster.png)" });
  let disk = BIG;
  const { paths } = start(async () => disk);
  await waitFor(() => expect(screen.getByRole("button", { name: "查看图片 初稿" })).toBeInTheDocument());
  const draft = () => screen.getByRole("button", { name: "查看图片 初稿" }).querySelector("img")!.getAttribute("src");
  const before = draft();
  disk = SMALL;
  items.push({ kind: "assistant", id: "itm_final", ts: Date.now(), streaming: false, md: "![终稿](out/poster.png)" });
  act(() => (source as unknown as { emit: (event: object) => void }).emit({ type: "thread", threadId: THREAD }));
  await waitFor(() => expect(screen.getByRole("button", { name: "查看图片 终稿" })).toBeInTheDocument());
  expect(paths()).toEqual(["out/poster.png", "out/poster.png"]);
  expect(screen.getByRole("button", { name: "查看图片 终稿" }).querySelector("img")!.getAttribute("src")).not.toBe(before);
  expect(draft()).toBe(before);
});
