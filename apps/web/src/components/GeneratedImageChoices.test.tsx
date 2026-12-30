// The card of an image that came back only as links of the reply.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toolRunOf, type BosunDataSource, type TimelineItem } from "@bosun/client-core";
import { MessageLinksContext } from "../markdown/context.ts";
import { replyImages, timelineRows, type TimelineRow } from "../timeline/work.ts";
import { GeneratedImage } from "./GeneratedImage.tsx";

afterEach(cleanup);

const draw = toolRunOf({ item: "d", kind: "tool_call", status: "completed", data: {
  server: "agy", name: "invoke_subagent", input: { TypeName: "image-generator", Role: "Designer", Prompt: "p" }, output: null, durationMs: 146,
} }, 1)!;
const LIST = { name: "这一轮回复里的图片" };

function card(md: string, projectRoot = "", readProjectImage?: (thread: string, path: string) => Promise<Uint8Array>) {
  const rows = timelineRows([
    { kind: "user", id: "u", ts: 0, md: "draw" } as unknown as TimelineItem,
    draw,
    { kind: "assistant", id: "a", ts: 2, md, streaming: false } as unknown as TimelineItem,
  ], false);
  const row = rows.find(entry => entry.kind === "drawing") as Extract<TimelineRow, { kind: "drawing" }>;
  const openFile = vi.fn();
  const source = { readAttachment: async () => new Uint8Array(), ...(readProjectImage && { readProjectImage }) } as unknown as BosunDataSource;
  const view = render(
    <MessageLinksContext.Provider value={{ openFile, pictures: { source, threadId: "t" as never, projectRoot, scratch: !projectRoot, machine: "m" } }}>
      <GeneratedImage row={row} />
    </MessageLinksContext.Provider>,
  );
  const pic = view.container.querySelector(".drawing .pic")!;
  return { openFile, text: () => view.container.textContent ?? "", pic };
}
const details = () => fireEvent.click(screen.getByRole("button", { name: /生成详情/ }));

it("the card does not guess, and its details let each image of the reply be opened by its own words", () => {
  const { openFile, text, pic } = card("成品 [海报](output/final.png)，[提示词](output/prompt.txt)，参考图 [参考](output/ref.png)。");
  expect(text()).toContain("回复里有 2 个图片链接，无法确定是哪一张");
  expect(pic.querySelector("button")).toBeNull();
  expect(screen.queryByRole("list", LIST)).toBeNull();

  details();
  expect(text()).toContain("可在下方分别查看");
  expect(text()).toContain("状态：调用记录没有附带图片");
  const items = [...screen.getByRole("list", LIST).querySelectorAll("li")];
  expect(items.map(item => item.textContent)).toEqual(["海报", "参考"]);
  fireEvent.click(items[1]!.querySelector("button")!);
  expect(openFile).toHaveBeenCalledWith("output/ref.png", undefined);
  fireEvent.click(items[0]!.querySelector("button")!);
  expect(openFile).toHaveBeenLastCalledWith("output/final.png", undefined);
});

it("lists at most six, names a path by its file only, and sends the rest to the reply", () => {
  const long = `a-very-long-file-name-${"x".repeat(80)}.png`;
  const links = [`[/Users/me/work/output/${long}](output/${long})`, ...Array.from({ length: 7 }, (_, at) => `[](output/p${at}.png)`)];
  const { text } = card(links.join(" "));
  expect(text()).toContain("回复里有 8 个图片链接，无法确定是哪一张");
  details();
  const items = [...screen.getByRole("list", LIST).querySelectorAll("li")];
  expect(items.map(item => item.textContent)).toEqual([long, "p0.png", "p1.png", "p2.png", "p3.png", "p4.png"]);
  expect(text()).not.toContain("/Users");
  expect(text()).toContain("另有 2 个图片链接，请在回复正文中查看。");
});

it("a link in code is an example, not an image of the reply", () => {
  const md = "比如 `[样例](out/no.png)` 这样写：\n\n```md\n[围栏](out/fence.png)\n```\n\n~~~\n[波浪](out/tilde.png)\n~~~\n\n[实际文件](out/yes.png)";
  expect(replyImages(md)).toEqual([{ href: "out/yes.png", label: "实际文件" }]);
  const { text, pic } = card(md);
  expect(text()).toContain("图片在回复里：实际文件");
  expect(pic.querySelectorAll("button")).toHaveLength(1);
});

it("a link that no file of the thread answers to is no image of the reply", () => {
  const bad = card("[样例](../no.png) [又一个](file://[scratch]/../no.png)");
  expect(bad.text()).toContain("没有收到图片");
  expect(bad.text()).not.toContain("图片在回复里");
  expect(bad.pic.querySelector("button")).toBeNull();
  cleanup();
  const good = card("[样例](../no.png) [成品](file://[scratch]/out/ok.png)");
  expect(good.text()).toContain("图片在回复里：成品");
  fireEvent.click(good.pic.querySelector("button")!);
  expect(good.openFile).toHaveBeenCalledWith("out/ok.png", undefined);
});

it("in a project, its own absolute paths count and others do not, and a path for a label shows only its file", () => {
  const { text, pic, openFile } = card("[/home/me/proj/out/poster.png](/home/me/proj/out/poster.png) [外面](/etc/b.png)", "/home/me/proj");
  expect(text()).toContain("图片在回复里：poster.png");
  expect(text()).not.toContain("/home/me");
  fireEvent.click(pic.querySelector("button")!);
  expect(openFile).toHaveBeenCalledWith("out/poster.png", undefined);
});

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));

beforeEach(() => vi.stubGlobal("IntersectionObserver", undefined));
afterEach(() => vi.unstubAllGlobals());

it("shows the images themselves where the project can be read, one large and several to choose from", async () => {
  const read = vi.fn(async (_thread: string, path: string) => {
    if (path.includes("gone")) throw Object.assign(new Error("gone"), { code: "not_found" });
    return PNG;
  });
  const { text, openFile } = card("成品 [海报](output/final.png)，参考图 [参考](output/gone.png)。", "", read);
  expect(text()).toContain("这一轮的回复里有 2 张，无法确定哪张是生成的");
  expect(text()).not.toContain("没有收到图片");
  await waitFor(() => expect(screen.getByRole("button", { name: "查看图片 海报" })).toBeInTheDocument());
  // One that cannot be read keeps its link, and does not take the other with it.
  expect(screen.queryByRole("button", { name: "查看图片 参考" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "参考" }));
  expect(openFile).toHaveBeenCalledWith("output/gone.png", undefined);
  fireEvent.click(screen.getByRole("button", { name: "查看图片 海报" }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  cleanup();

  const one = card("[海报](output/only.png) 和 [提示词](output/prompt.txt)", "", read);
  expect(one.text()).toContain("回复里的图片：海报");
  await waitFor(() => expect(screen.getByRole("button", { name: "查看图片 海报" })).toBeInTheDocument());
});
