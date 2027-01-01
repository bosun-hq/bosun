import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { ArtifactItem, BosunDataSource } from "@bosun/client-core";
import { ArtifactPreviewPane } from "./components/ArtifactPreviewPane.tsx";
import { useArtifactLoads } from "./state/artifact-loads.ts";
import { MarkdownBody } from "./components/MarkdownBody.tsx";

afterEach(cleanup);

it("never shows the marks of a reply that is still being written", () => {
  const text = "先说 **重点**，面积是 $\\pi r^2$。\n\n| 名称 | 数量 |\n| --- | --- |\n| **甲** | 1 |\n| 乙 | 2 |\n\n$$\nE = mc^2\n$$\n\n再看 \\(\\frac{a}{b}\\) 和：\n\n\\[\n\\sum_{i=1}^{n} x_i\n\\]\n\n- 见 [文档](https://example.com)";
  const { container, rerender } = render(<MarkdownBody markdown="" streaming />);
  for (let end = 1; end <= text.length; end++) {
    rerender(<MarkdownBody markdown={text.slice(0, end)} streaming />);
    const shown = container.cloneNode(true) as HTMLElement;
    for (const source of shown.querySelectorAll("annotation")) source.remove();
    expect(shown.textContent, JSON.stringify(text.slice(0, end))).not.toMatch(/\*\*|\||\\|\$|\]\(|---/);
  }
}, 30_000);

it("loads the content of a new version of the artifact that is open", async () => {
  const item = { kind: "artifact", id: "a", ts: 1, title: "网站", state: "active", artifactKind: "site", version: 1, previewHtml: "<p>1</p>" } as unknown as ArtifactItem;
  const { previewHtml: _, ...bare } = item;
  let shown = item;
  const load = vi.fn(async () => {});
  const source = {
    connection: () => "connected", subscribe: () => () => {}, thread: () => ({ items: [shown] }), loadArtifactPreview: load,
  } as unknown as BosunDataSource;
  const Pane = ({ next }: { next: ArtifactItem }) => <ArtifactPreviewPane item={next} threadId="thr_1" loads={useArtifactLoads(source)} onClose={vi.fn()} />;
  const { rerender } = render(<Pane next={item} />);
  const show = (version: number) => act(async () => {
    shown = { ...bare, version } as ArtifactItem;
    rerender(<Pane next={shown} />);
  });
  expect(load).not.toHaveBeenCalled();
  await show(2);
  expect(load).toHaveBeenCalledTimes(1);
  await show(2);
  expect(load).toHaveBeenCalledTimes(1);
  await show(3);
  expect(load).toHaveBeenCalledTimes(2);
});
