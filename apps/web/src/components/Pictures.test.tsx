import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toolRunOf, type AttachmentMeta, type BosunDataSource, type ToolRunItem } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";

import { MessageLinksContext } from "../markdown/context.ts";
import { clearPictures } from "../state/pictures.ts";
import { timelineRows } from "../timeline/work.ts";
import { GeneratedImage } from "./GeneratedImage.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { MessageFiles } from "./Pictures.tsx";
import { ToolRunRow } from "./ToolCalls.tsx";

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
const file = (id: string, more: Partial<AttachmentMeta> = {}): AttachmentMeta => ({ id, name: `${id}.png`, bytes: 70, kind: "image", mime: "image/png", ...more });

let made = 0;
beforeEach(() => {
  made = 0;
  // The one of the test page never reports anything.
  vi.stubGlobal("IntersectionObserver", undefined);
  URL.createObjectURL = vi.fn(() => `blob:${++made}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(clearPictures);

const show = (source: Partial<BosunDataSource>, children: React.ReactNode) => render(
  <MessageLinksContext.Provider value={{ pictures: { source: source as BosunDataSource, threadId: "t" as never, projectRoot: "/p", scratch: false, machine: "m" } }}>
    {children}
  </MessageLinksContext.Provider>,
);

test("the pictures of a message open over the window, and the keys go through them and close", async () => {
  const readAttachment = vi.fn(async () => PNG);
  show({ readAttachment }, <MessageFiles itemId="i" files={[file("a"), file("b"), file("c", { name: "c.log", kind: "file" })]} />);
  expect(screen.getByText(/c\.log/)).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: /查看图片 a\.png/ }));
  expect(screen.getByRole("dialog", { name: "查看图片 a.png" }).textContent).toContain("1 / 2");
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(screen.getByRole("dialog", { name: "查看图片 b.png" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "下一张" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "放大" }));
  expect(screen.getByRole("dialog").textContent).toContain("125%");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(readAttachment).toHaveBeenCalledTimes(2);
});

test("saving goes to the app where it can save, and says so", async () => {
  const saveFile = vi.fn(async () => {});
  show({ readAttachment: async () => PNG, saveFile }, <MessageFiles itemId="i" files={[file("a")]} />);
  fireEvent.click(await screen.findByRole("button", { name: /查看图片/ }));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await screen.findByText("已保存到“下载”");
  expect(saveFile).toHaveBeenCalledWith("a.png", PNG);
});

test("a picture that cannot be read says why, and offers another try only when that can help", async () => {
  const readAttachment = vi.fn()
    .mockRejectedValueOnce(new ProtocolError("attachment_not_synced", "还没同步到这台设备"))
    .mockResolvedValueOnce(PNG);
  show({ readAttachment }, <MessageFiles itemId="i" files={[file("a")]} />);
  fireEvent.click(await screen.findByRole("button", { name: "重新读取 a.png" }));
  await screen.findByRole("button", { name: /查看图片/ });

  show({ readAttachment: async () => { throw new ProtocolError("attachment_expired", "附件已过期"); } }, <MessageFiles itemId="j" files={[file("x")]} />);
  await screen.findByText("附件已过期");
  expect(screen.queryByRole("button", { name: "重新读取 x.png" })).toBeNull();

  // What is not a picture is not drawn, whatever its name says.
  show({ readAttachment: async () => new TextEncoder().encode("<svg onload=x>") }, <MessageFiles itemId="k" files={[file("y")]} />);
  await waitFor(() => expect(screen.getByTestId("picture:y").dataset.state).toBe("error"));
  expect(made).toBe(1);
});

test("a picture that the agent drew stands on its own row in each state", async () => {
  const run = (status: "ok" | "running" | "failed", more: object = {}): ToolRunItem => ({
    kind: "tool_run", id: "g", summary: "", ts: 1,
    steps: [{ id: "g", kind: "mcp", status, title: "x", duration: "", generatedImage: { prompt: "一只猫" }, ...more }],
  });
  const row = (item: ToolRunItem, working = false) => {
    const rows = timelineRows([item], working);
    expect(rows).toHaveLength(1);
    if (rows[0]?.kind !== "drawing") throw new Error("not a drawing");
    return <GeneratedImage row={rows[0]} />;
  };
  const source = { readAttachment: async () => PNG };
  show(source, row(run("running"), true));
  expect(screen.getByText("正在生成图片…")).toBeTruthy();
  show(source, row(run("failed", { output: "太多请求" })));
  expect(screen.getByText("图片生成失败")).toBeTruthy();
  show(source, row(run("ok", { output: "/tmp/cat.png" })));
  expect(screen.getByText("图片已生成，附件未同步")).toBeTruthy();
  // Without any result nobody knows that there is an image.
  show(source, row(run("ok")));
  expect(screen.getByText("没有收到图片")).toBeTruthy();
  show(source, row(run("ok", { attachments: [file("cat")] })));
  await screen.findByRole("button", { name: /查看图片 cat\.png/ });
  fireEvent.click(screen.getByRole("button", { name: "生成的图片" }));
  expect(screen.getByText("提示词：一只猫")).toBeTruthy();
});

test("the picture of a tool is read under the name of its record", async () => {
  const attachments = [{ id: "att_1", name: "cat.png", mime: "image/png", size: 70, blob: "b", fileKey: "k" }];
  for (const [item, data] of [
    ["itm_drawn", { server: "codex", name: "imageGeneration", input: { prompt: "一只猫" }, attachments }],
    ["itm_shot", { server: "browser", name: "screenshot", input: {}, attachments }],
  ] as const) {
    const row = timelineRows([toolRunOf({ kind: "tool_call", item, status: "completed", data }, 1)!], false)[0];
    if (row?.kind !== "drawing" && row?.kind !== "calls") throw new Error("no row for the tool");
    // A device knows a file only under its record.
    const readAttachment = vi.fn(async (_thread: string, from: string) => {
      if (from !== item) throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
      return PNG;
    });
    const view = show({ readAttachment }, row.kind === "drawing" ? <GeneratedImage row={row} /> : <ToolRunRow row={row} waiting={false} desktop />);
    const run = screen.queryByRole("button", { name: /工作记录/ });
    if (run) fireEvent.click(run);
    await screen.findByRole("button", { name: /查看图片 cat\.png/ });
    expect(readAttachment).toHaveBeenCalledWith("t", item, "att_1");
    view.unmount();
    clearPictures();
  }
});

test("the place of a drawn picture has one size from the first moment to the picture, whatever comes in between", async () => {
  const run = (status: "ok" | "running" | "failed" | "interrupted", attachments?: AttachmentMeta[]): ToolRunItem => ({
    kind: "tool_run", id: "g", summary: "", ts: 1,
    steps: [{ id: "g", kind: "mcp", status, title: "x", duration: "", generatedImage: {}, ...(attachments ? { attachments } : {}) }],
  });
  const readAttachment = vi.fn().mockRejectedValueOnce(new ProtocolError("attachment_not_synced", "还没同步")).mockResolvedValue(PNG);
  const drawn = (item: ToolRunItem, working = false) => {
    const row = timelineRows([item], working)[0];
    if (row?.kind !== "drawing") throw new Error("not a drawing");
    return (
      <MessageLinksContext.Provider value={{ pictures: { source: { readAttachment } as unknown as BosunDataSource, threadId: "t" as never, projectRoot: "/p", scratch: false, machine: "m" } }}>
        <GeneratedImage row={row} />
      </MessageLinksContext.Provider>
    );
  };
  const { container, rerender } = render(drawn(run("running"), true));
  const places = () => [...container.querySelectorAll<HTMLElement>(".pic")];
  const size = () => { expect(places()).toHaveLength(1); return [places()[0]!.style.width, places()[0]!.style.aspectRatio]; };
  const first = size();
  expect(first).toEqual(["480px", "480 / 320"]);
  expect(places()[0]!.dataset.state).toBe("loading");
  // The picture is there, and its file comes later. It is higher than wide.
  rerender(drawn(run("ok")));
  expect(size()).toEqual(first);
  expect(places()[0]!.dataset.state).toBe("none");
  rerender(drawn(run("ok", [file("tall", { width: 1024, height: 1536 })])));
  expect(size()).toEqual(first);
  fireEvent.click(await screen.findByRole("button", { name: "重新读取 tall.png" }));
  await screen.findByRole("button", { name: /查看图片 tall\.png/ });
  expect(size()).toEqual(first);
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(screen.queryByRole("status")).toBeNull();

  for (const [status, words] of [["failed", "图片生成失败"], ["interrupted", "图片生成已中断"]] as const) {
    rerender(drawn(run(status)));
    expect(size()).toEqual(first);
    expect(places()[0]!.dataset.state).toBe("none");
    expect(screen.getByRole("status").textContent).toBe(words);
  }
  // A turn that ended without a word about the picture leaves nothing turning.
  rerender(drawn(run("running"), false));
  expect(screen.getByRole("status").textContent).toBe("图片生成已中断");
});

test("a picture that is already there when the conversation opens stands in its own shape", async () => {
  show({ readAttachment: async () => PNG }, <MessageFiles itemId="i" large files={[file("tall", { width: 1024, height: 1536 })]} />);
  expect(screen.getByTestId("picture:tall").style.aspectRatio).toBe("320 / 480");
});

test("a picture that could not be read is tried again by itself, ever more seldom, and at once when its machine is back", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms).then(() => {}));
  try {
    const readAttachment = vi.fn(async (): Promise<Uint8Array> => { throw new ProtocolError("attachment_not_synced", "还没同步到这台设备"); });
    const at = (reach: string) => (
      <MessageLinksContext.Provider value={{ pictures: { source: { readAttachment } as unknown as BosunDataSource, threadId: "t" as never, projectRoot: "/p", scratch: false, machine: "m", reach } }}>
        <MessageFiles itemId="i" files={[file("a")]} />
      </MessageLinksContext.Provider>
    );
    const { rerender } = render(at("off"));
    await screen.findByText("还没同步到这台设备，会自动重试");
    expect(readAttachment).toHaveBeenCalledTimes(1);
    await later(5_000);
    expect(readAttachment).toHaveBeenCalledTimes(2);
    await later(5_000);
    expect(readAttachment).toHaveBeenCalledTimes(2);
    // It gives up in the end, and the button stays.
    for (let minute = 0; minute < 60; minute++) await later(60_000);
    expect(readAttachment).toHaveBeenCalledTimes(7);
    expect(screen.getByText("还没同步到这台设备")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新读取 a.png" })).toBeTruthy();
    readAttachment.mockResolvedValue(PNG);
    rerender(at("on"));
    await screen.findByRole("button", { name: /查看图片/ });
    expect(readAttachment).toHaveBeenCalledTimes(8);
  } finally {
    vi.useRealTimers();
  }
});

test("a reply shows the pictures of its project, and never asks the web for one", async () => {
  const readProjectImage = vi.fn(async () => PNG);
  const { container } = show({ readProjectImage }, <MarkdownBody markdown={"![图](docs/a.png) ![外](https://example.com/b.png) ![密](../.env)"} />);
  await screen.findByRole("button", { name: "查看图片 图" });
  expect(readProjectImage.mock.calls).toEqual([["t", "docs/a.png"]]);
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(container.textContent).toContain("此主机未获准访问（example.com）");
  expect(container.textContent).toContain("目录外路径，无法读取");
});

test("signing out lets go of every picture", async () => {
  show({ readAttachment: async () => PNG }, <MessageFiles itemId="i" files={[file("a")]} />);
  await screen.findByRole("button", { name: /查看图片/ });
  clearPictures();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:1");
});
