import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import type { BosunDataSource, ToolRunItem } from "@bosun/client-core";
import { MessageLinksContext } from "../markdown/context.ts";
import { GeneratedImage } from "./GeneratedImage.tsx";
import { timelineRows } from "../timeline/work.ts";
import { readFileSync } from "node:fs";
const css = readFileSync("src/styles/timeline.css","utf8");

test("a generated picture keeps a sized placeholder while waiting for its attachment", () => {
  const source = { readAttachment: () => new Promise<Uint8Array>(() => {}) } as unknown as BosunDataSource;
  function display(done: boolean) {
    const run: ToolRunItem = {
      kind: "tool_run", id: "g", ts: 1, summary: "",
      steps: [{
        id: "g", kind: "mcp", status: done ? "ok" : "running", title: "画图", duration: "",
        generatedImage: {},
        ...(done ? { attachments: [{ kind: "image" as const, id: "p", name: "test.png", mime: "image/png", width: 1536, height: 1024, bytes: 12000 }] } : {}),
      }],
    };
    const row = timelineRows([run], !done)[0];
    if (row?.kind !== "drawing") throw new Error("drawing row missing");
    return <MessageLinksContext.Provider value={{pictures: {source, threadId: "thread" as never, projectRoot: "/project", scratch: false, machine: "machine"}}}>
      <GeneratedImage row={row} />
    </MessageLinksContext.Provider>;
  }
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.appendChild(sheet);
  const view = render(display(false));
  const placeholder = screen.getByRole("status");
  expect(placeholder.textContent).toContain("正在生成图片");
  const boxes = [placeholder, ...view.container.querySelectorAll<HTMLElement>(".drawing, .drawing *")];
  const styles = boxes.map(box => getComputedStyle(box));
  const hasFrame = styles.some(s => s.aspectRatio && s.aspectRatio !== "auto" || parseFloat(s.minHeight) >= 150 || parseFloat(s.height) >= 150);
  console.log("running", { minHeight: getComputedStyle(placeholder).minHeight, hasFrame });
  expect(getComputedStyle(view.container.querySelector(".drawing")!).display).toBe("flex");
  sheet.remove();
  view.rerender(display(true));
  const image = screen.getByTestId("picture:p");
  console.log("attachment", { width: image.style.width, ratio: image.style.aspectRatio });
  expect(screen.queryByText("正在生成图片…")).toBeNull();
  expect(image.style.width).toBe("480px");
  expect(hasFrame, "生成中应为图片预留空间").toBe(true);
});
